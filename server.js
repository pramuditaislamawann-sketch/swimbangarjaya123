const express = require('express');
const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const ExcelJS = require('exceljs');
const {
  cleanText,
  cleanLower,
  nextId,
  hashPassword,
  verifyPassword,
  createSession,
  lockKey,
  MAX_LOGIN_ATTEMPTS,
  LOCKOUT_MS,
  toNumber,
} = require('./lib/security');
const {
  validateStudentPayload,
  validateCoachPayload,
  validateAttendance,
  validateSchedule,
  validateProgram,
  validateDevelopment,
  validatePayment,
} = require('./lib/validators');
const { DB_PROVIDER, readDb, writeDb, resetDb, bootstrapDb, auditLog, readAuditLogs } = require('./lib/store');
const { monitorRequests, recordAppEvent, recordError, getSystemStatus, readJsonLines } = require('./lib/monitoring');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '10mb' }));
app.use(monitorRequests());
app.use(express.static(__dirname));
app.get(['/app', '/login', '/portal'], (req, res) => res.sendFile(path.join(__dirname, 'portal.html')));

function wrap(fn) {
  return function wrapped(req, res, next) {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

function validationError(res, message) {
  return res.status(400).json({ error: message });
}

async function logAction(req, action, entityType, entityId, details = {}) {
  await auditLog({
    actorRole: req?.session?.role || null,
    actorId: req?.session?.userId || null,
    action,
    entityType,
    entityId,
    details,
  });
}

const auth = wrap(async (req, res, next) => {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Unauthorized' });
  const db = await readDb();
  const session = db.sessions.find((s) => s.token === token);
  if (!session) return res.status(401).json({ error: 'Session expired' });
  req.db = db;
  req.session = session;
  next();
});


const DEFAULT_INVOICE_SETTINGS = {
  companyName: 'SWIM BANGAR',
  companyTagline: 'Program Kursus Renang Siswa & Dewasa',
  companyAddress: 'Bandung, Indonesia',
  companyEmail: 'Swimbangar@gmail.com',
  companyPhone: '0853-5586-5886',
  bankName: '',
  bankAccountNumber: '',
  bankAccountName: '',
  footerNote: 'Invoice ini sah, dibuat otomatis oleh sistem Swim Bangar, dan dapat digunakan sebagai bukti pembayaran resmi.',
};

function sanitizeInvoiceSettings(input = {}) {
  return {
    companyName: cleanText(input.companyName, DEFAULT_INVOICE_SETTINGS.companyName),
    companyTagline: cleanText(input.companyTagline, DEFAULT_INVOICE_SETTINGS.companyTagline),
    companyAddress: cleanText(input.companyAddress, DEFAULT_INVOICE_SETTINGS.companyAddress),
    companyEmail: cleanText(input.companyEmail, DEFAULT_INVOICE_SETTINGS.companyEmail),
    companyPhone: cleanText(input.companyPhone, DEFAULT_INVOICE_SETTINGS.companyPhone),
    bankName: cleanText(input.bankName, ''),
    bankAccountNumber: cleanText(input.bankAccountNumber, ''),
    bankAccountName: cleanText(input.bankAccountName, ''),
    footerNote: cleanText(input.footerNote, DEFAULT_INVOICE_SETTINGS.footerNote),
  };
}

function getInvoiceSettings(db = {}) {
  return sanitizeInvoiceSettings({ ...DEFAULT_INVOICE_SETTINGS, ...(db.invoiceSettings || {}) });
}

function hidePassword() {
  return undefined;
}

function parsePackageSessionTotal(packageName = '', explicitTotal = 0) {
  const normalizedTotal = Number(explicitTotal || 0);
  if (normalizedTotal > 0) return normalizedTotal;
  const match = String(packageName || '').match(/(\d+)\s*x/i);
  return match ? Number(match[1]) : 0;
}

function countConsumedSessions(attendance = [], packageCycleId = '') {
  const hadirDates = new Set();
  (attendance || []).forEach((item) => {
    if (String(item?.status || '').toLowerCase() !== 'hadir') return;
    if (packageCycleId && String(item?.packageCycleId || '') !== String(packageCycleId)) return;
    if (!item?.date) return;
    hadirDates.add(String(item.date));
  });
  return hadirDates.size;
}

function buildPackageCycle(student = {}, overrides = {}) {
  const totalSessions = parsePackageSessionTotal(overrides.packageName || student.packageName, overrides.packageSessionTotal || student.packageSessionTotal || student.packageTotalSessions || 0);
  const usedSessions = Number(overrides.packageUsedSessions || 0);
  return {
    id: overrides.id || nextId('pkg-'),
    label: overrides.label || cleanText(overrides.packageName, student.packageName || '-'),
    totalSessions,
    usedSessions,
    remainingSessions: totalSessions > 0 ? Math.max(totalSessions - usedSessions, 0) : 0,
    startedAt: overrides.startedAt || new Date().toISOString(),
    closedAt: overrides.closedAt || null,
    resetReason: overrides.resetReason || '',
    status: overrides.status || 'active',
  };
}

function ensureStudentPackageState(student) {
  if (!student) return null;
  student.packageHistory ||= [];
  const activeCycleId = String(student.activePackageCycleId || '');
  let activeCycle = (student.packageHistory || []).find((item) => String(item.id) === activeCycleId && item.status === 'active');
  if (!activeCycle) {
    const legacyTotal = parsePackageSessionTotal(student.packageName, student.packageSessionTotal || student.packageTotalSessions || 0);
    const legacyUsed = Number(student.packageUsedSessions || countConsumedSessions(student.attendance || []));
    activeCycle = buildPackageCycle(student, {
      packageName: student.packageName,
      packageSessionTotal: legacyTotal,
      packageUsedSessions: legacyUsed,
      startedAt: student.joinDate ? `${student.joinDate}T00:00:00.000Z` : new Date().toISOString(),
    });
    student.packageHistory.unshift(activeCycle);
    student.activePackageCycleId = activeCycle.id;
  }
  student.packageHistory = (student.packageHistory || []).map((cycle) => {
    const isActive = String(cycle.id) === String(student.activePackageCycleId);
    const usedSessions = isActive
      ? countConsumedSessions(student.attendance || [], cycle.id)
      : Number(cycle.usedSessions || 0);
    const totalSessions = parsePackageSessionTotal(cycle.label, cycle.totalSessions || 0);
    return {
      ...cycle,
      totalSessions,
      usedSessions,
      remainingSessions: totalSessions > 0 ? Math.max(totalSessions - usedSessions, 0) : 0,
      status: isActive ? 'active' : (cycle.status || 'archived'),
      closedAt: isActive ? null : (cycle.closedAt || new Date().toISOString()),
    };
  });
  return student.packageHistory.find((item) => String(item.id) === String(student.activePackageCycleId)) || null;
}

function startNewPackageCycle(student, packageName, packageSessionTotal, meta = {}) {
  const activeCycle = ensureStudentPackageState(student);
  if (activeCycle) {
    activeCycle.status = 'archived';
    activeCycle.closedAt = meta.closedAt || new Date().toISOString();
  }
  const nextCycle = buildPackageCycle(student, {
    packageName,
    packageSessionTotal,
    startedAt: meta.startedAt || new Date().toISOString(),
    resetReason: meta.resetReason || '',
  });
  student.packageName = packageName;
  student.packageSessionTotal = nextCycle.totalSessions;
  student.activePackageCycleId = nextCycle.id;
  student.packageHistory.unshift(nextCycle);
  return nextCycle;
}

function syncStudentPackageProgress(student) {
  if (!student) return student;
  const activeCycle = ensureStudentPackageState(student);
  const totalSessions = Number(activeCycle?.totalSessions || parsePackageSessionTotal(student.packageName, student.packageSessionTotal || 0));
  const usedSessions = Number(activeCycle?.usedSessions || 0);
  student.packageTotalSessions = totalSessions;
  student.packageUsedSessions = usedSessions;
  student.packageRemainingSessions = totalSessions > 0 ? Math.max(totalSessions - usedSessions, 0) : 0;
  return student;
}

function publicStudent(student) {
  syncStudentPackageProgress(student);
  return { ...student, password: hidePassword(student.password) };
}

function publicCoach(coach) {
  return {
    ...coach,
    password: hidePassword(coach.password),
    assignedStudentIds: coach.assignedStudentIds || [],
    studentCount: (coach.assignedStudentIds || []).length,
    status: coach.status || 'Aktif',
    phone: coach.phone || '-',
    notes: coach.notes || '',
    unavailableSlots: Array.isArray(coach.unavailableSlots) ? coach.unavailableSlots : [],
  };
}


function normalizeCoachIdentity(value) {
  return cleanText(value)
    .toLowerCase()
    .replace(/^coach\s+/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function coachIdentityMatches(item = {}, coach = {}) {
  const coachId = cleanText(coach.id);
  const coachName = cleanText(coach.name);
  const coachUsername = cleanText(coach.username);
  const normalizedCoachName = normalizeCoachIdentity(coachName);
  const normalizedCoachUsername = normalizeCoachIdentity(coachUsername);
  const candidateValues = [
    cleanText(item.coachId),
    cleanText(item.coachName),
    cleanText(item.coachUsername),
    cleanText(item.coach),
    cleanText(item.name),
    cleanText(item.username),
  ].filter(Boolean);
  const normalizedCandidates = candidateValues.map((value) => normalizeCoachIdentity(value)).filter(Boolean);

  return Boolean(
    (coachId && candidateValues.includes(coachId))
    || (coachUsername && candidateValues.includes(coachUsername))
    || (coachName && candidateValues.includes(coachName))
    || (normalizedCoachName && normalizedCandidates.includes(normalizedCoachName))
    || (normalizedCoachUsername && normalizedCandidates.includes(normalizedCoachUsername))
  );
}

function findCoachByIdentity(db, item = {}) {
  const candidateValues = [
    cleanText(item.coachId),
    cleanText(item.coachName),
    cleanText(item.coachUsername),
    cleanText(item.coach),
    cleanText(item.name),
    cleanText(item.username),
  ].filter(Boolean);
  const normalizedCandidates = candidateValues.map((value) => normalizeCoachIdentity(value)).filter(Boolean);

  return (db.accounts?.coaches || []).find((coach) => {
    const coachId = cleanText(coach.id);
    const coachName = cleanText(coach.name);
    const coachUsername = cleanText(coach.username);
    const normalizedCoachName = normalizeCoachIdentity(coachName);
    const normalizedCoachUsername = normalizeCoachIdentity(coachUsername);
    return candidateValues.includes(coachId)
      || candidateValues.includes(coachName)
      || candidateValues.includes(coachUsername)
      || normalizedCandidates.includes(normalizedCoachName)
      || normalizedCandidates.includes(normalizedCoachUsername);
  }) || null;
}

function syncCoachAssignments(db, coach) {
  const nextAssignedIds = Array.from(new Set((coach.assignedStudentIds || []).filter(Boolean)));
  coach.assignedStudentIds = nextAssignedIds;
  const coachName = coach.name;
  db.students.forEach((student) => {
    if (nextAssignedIds.includes(student.id)) {
      student.coach = coachName;
    } else if (student.coach === coachName) {
      student.coach = 'Belum ditentukan';
    }
  });
}

function removeCoachAssignments(db, coach) {
  db.students.forEach((student) => {
    if ((coach.assignedStudentIds || []).includes(student.id) || student.coach === coach.name) {
      student.coach = 'Belum ditentukan';
    }
  });
  coach.assignedStudentIds = [];
}

function isStudentLinkedToCoach(student = {}, coach = {}) {
  if (!student || !coach) return false;
  const assignedIds = coach.assignedStudentIds || [];
  if (assignedIds.includes(student.id)) return true;
  const studentCoach = normalizeCoachIdentity(student.coach);
  const coachName = normalizeCoachIdentity(coach.name);
  const coachUsername = normalizeCoachIdentity(coach.username);
  return Boolean(studentCoach && (studentCoach === coachName || studentCoach === coachUsername));
}

function getVisibleStudents(db, session) {
  if (session.role === 'admin' || session.role === 'finance') return db.students.map(publicStudent);
  if (session.role === 'coach') {
    const coach = db.accounts.coaches.find((c) => c.id === session.userId);
    return db.students.filter((s) => isStudentLinkedToCoach(s, coach)).map(publicStudent);
  }
  return db.students.filter((s) => s.id === session.userId).map(publicStudent);
}

function getCurrentUser(db, session) {
  if (session.role === 'admin') return { role: 'admin', ...db.accounts.admin, password: undefined };
  if (session.role === 'finance') return { role: 'finance', ...(db.accounts.finance || {}), password: undefined };
  if (session.role === 'coach') {
    const coach = db.accounts.coaches.find((c) => c.id === session.userId);
    return { role: 'coach', ...publicCoach(coach) };
  }
  const student = db.students.find((s) => s.id === session.userId);
  return { role: 'student', ...publicStudent(student) };
}

function addNotification(student, type, message) {
  student.notifications = [{ id: Date.now(), type, message }, ...(student.notifications || [])].slice(0, 20);
}

function syncAllStudentPackageProgress(db) {
  (db?.students || []).forEach((student) => syncStudentPackageProgress(student));
}

function requireAdmin(req, res) {
  if (req.session.role !== 'admin') {
    res.status(403).json({ error: 'Forbidden' });
    return false;
  }
  return true;
}

function requireFinanceAccess(req, res) {
  if (!['admin', 'finance'].includes(req.session.role)) {
    res.status(403).json({ error: 'Forbidden' });
    return false;
  }
  return true;
}

function ensureFinanceShape(db) {
  syncAllStudentPackageProgress(db);
  db.finance ||= { coachEarnings: [], transactions: [] };
  db.finance.coachEarnings ||= [];
  db.finance.transactions ||= [];
  const finance = db.finance;
  finance.transactions = finance.transactions.map((entry) => ({ paymentMethod: entry.paymentMethod || entry.method || 'Transfer Bank', status: entry.status || 'Lunas', ...entry }));
  finance.coachEarnings.forEach((item) => {
    const matchedCoach = findCoachByIdentity(db, item);
    if (matchedCoach) {
      item.coachId = matchedCoach.id;
      item.coachName = matchedCoach.name;
      item.coachUsername = matchedCoach.username || item.coachUsername || '';
    }
    const linked = finance.transactions.find((entry) => entry.source === 'coach_payment' && entry.sourceCoachEarningId === item.id);
    if (item.status === 'Dibayar') {
      if (linked) {
        item.linkedTransactionId = linked.id;
      } else {
        const expense = buildCoachPaymentExpense(item);
        finance.transactions.unshift(expense);
        item.linkedTransactionId = expense.id;
      }
    } else if (linked) {
      finance.transactions = finance.transactions.filter((entry) => entry.id !== linked.id);
      item.linkedTransactionId = null;
    }
  });
  return finance;
}

function buildCoachPaymentExpense(item = {}) {
  return {
    id: nextId('TRX'),
    type: 'Pengeluaran',
    date: new Date().toISOString().slice(0, 10),
    category: 'Gaji pelatih',
    amount: Number(item.amount || 0),
    description: cleanText(`Pembayaran coach - ${item.coachName || 'Coach'} (${item.month || '-'})`) || 'Pembayaran coach',
    createdAt: new Date().toISOString(),
    source: 'coach_payment',
    sourceCoachEarningId: item.id,
    paymentMethod: 'Transfer Bank',
    status: 'Lunas',
    locked: true,
  };
}

function removeLinkedCoachPaymentTransaction(finance, coachEarningId) {
  if (!finance?.transactions?.length || !coachEarningId) return null;
  const linked = finance.transactions.find((entry) => entry.source === 'coach_payment' && entry.sourceCoachEarningId === coachEarningId);
  if (!linked) return null;
  finance.transactions = finance.transactions.filter((entry) => entry.id !== linked.id);
  return linked;
}

function getFinanceSummaryFromData(financeData = {}) {
  const coachEarnings = financeData.coachEarnings || [];
  const transactions = financeData.transactions || [];
  const coachPendingTotal = coachEarnings.filter((item) => item.status !== 'Dibayar').reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const coachPaidTotal = coachEarnings.filter((item) => item.status === 'Dibayar').reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const cashInTotal = transactions.filter((item) => item.type === 'Pendapatan').reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const cashOutTotal = transactions.filter((item) => item.type === 'Pengeluaran').reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const coachTotalsMap = new Map();
  coachEarnings.forEach((item) => {
    const coachId = cleanText(item.coachId) || cleanText(item.coachName) || 'unknown';
    const coachName = cleanText(item.coachName) || 'Coach';
    const amount = Number(item.amount || 0);
    const bucket = coachTotalsMap.get(coachId) || { coachId, coachName, totalAmount: 0, pendingAmount: 0, paidAmount: 0, entryCount: 0 };
    bucket.totalAmount += amount;
    bucket.entryCount += 1;
    if (item.status === 'Dibayar') bucket.paidAmount += amount;
    else bucket.pendingAmount += amount;
    coachTotalsMap.set(coachId, bucket);
  });
  const coachTotals = Array.from(coachTotalsMap.values()).sort((a, b) => {
    if (b.totalAmount !== a.totalAmount) return b.totalAmount - a.totalAmount;
    return String(a.coachName || '').localeCompare(String(b.coachName || ''));
  });
  return {
    coachPendingTotal,
    coachPaidTotal,
    cashInTotal,
    cashOutTotal,
    netCash: cashInTotal - cashOutTotal,
    pendingCoachCount: coachEarnings.filter((item) => item.status !== 'Dibayar').length,
    paidCoachCount: coachEarnings.filter((item) => item.status === 'Dibayar').length,
    incomeCount: transactions.filter((item) => item.type === 'Pendapatan').length,
    expenseCount: transactions.filter((item) => item.type === 'Pengeluaran').length,
    coachTotals,
  };
}

function getFinanceSummary(db) {
  return getFinanceSummaryFromData(ensureFinanceShape(db));
}

function getCoachFinanceView(db, coach) {
  const finance = ensureFinanceShape(db);
  const coachEarnings = (finance.coachEarnings || []).map((item) => {
    const matchedCoach = findCoachByIdentity(db, item);
    if (!matchedCoach) return item;
    return { ...item, coachId: matchedCoach.id, coachName: matchedCoach.name, coachUsername: matchedCoach.username || item.coachUsername || '' };
  }).filter((item) => coachIdentityMatches(item, coach));
  return {
    coachEarnings,
    transactions: [],
    summary: getFinanceSummaryFromData({ coachEarnings, transactions: [] }),
  };
}

function validateCoachEarning(body = {}) {
  const coachId = cleanText(body.coachId);
  const coachName = cleanText(body.coachName);
  const coachUsername = cleanText(body.coachUsername);
  const month = cleanText(body.month);
  const notes = cleanText(body.notes);
  const amount = toNumber(body.amount, 0);
  if (!coachId && !coachName && !coachUsername) return { error: 'Coach wajib dipilih' };
  if (!month) return { error: 'Bulan wajib diisi' };
  if (amount <= 0) return { error: 'Nominal pendapatan coach harus lebih dari 0' };
  return { value: { coachId, coachName, coachUsername, month, notes, amount } };
}

function validateFinanceTransaction(body = {}) {
  const type = cleanText(body.type);
  const category = cleanText(body.category);
  const description = cleanText(body.description);
  const date = cleanText(body.date) || new Date().toISOString().slice(0, 10);
  const amount = toNumber(body.amount, 0);
  const paymentMethod = cleanText(body.paymentMethod || body.method || body.metodeBayar) || 'Transfer Bank';
  const status = cleanText(body.status || body.paymentStatus || body.settlementStatus) || 'Lunas';
  if (!['Pendapatan', 'Pengeluaran'].includes(type)) return { error: 'Tipe transaksi harus Pendapatan atau Pengeluaran' };
  if (!category) return { error: 'Kategori wajib diisi' };
  if (!description) return { error: 'Keterangan wajib diisi' };
  if (amount <= 0) return { error: 'Nominal transaksi harus lebih dari 0' };
  if (!['Lunas', 'Belum Lunas'].includes(status)) return { error: 'Status harus Lunas atau Belum Lunas' };
  return { value: { type, category, description, date, amount, paymentMethod, status } };
}

function canAccessStudent(req, student) {
  if (req.session.role === 'admin') return true;
  if (req.session.role === 'student') return req.session.userId === student.id;
  if (req.session.role === 'coach') {
    const coach = req.db.accounts.coaches.find((c) => c.id === req.session.userId);
    return isStudentLinkedToCoach(student, coach);
  }
  return false;
}

function canManageStudent(req, student) {
  return req.session.role === 'admin' || (req.session.role === 'coach' && canAccessStudent(req, student));
}

function requireStudentManager(req, res, student) {
  if (!canManageStudent(req, student)) {
    res.status(403).json({ error: 'Forbidden' });
    return false;
  }
  return true;
}

function collectionKeyByType(type) {
  return type === 'program' ? 'programs' : type === 'payment' ? 'payments' : type;
}

function findNestedRecord(student, type, recordId) {
  const key = collectionKeyByType(type);
  return (student[key] || []).find((item) => String(item.id) === String(recordId));
}

function findStudentOr404(req, res) {
  const student = req.db.students.find((s) => s.id === req.params.id);
  if (!student) {
    res.status(404).json({ error: 'Student not found' });
    return null;
  }
  return student;
}

function paymentOutstandingStatus(student) {
  const latest = (student.payments || [])[0];
  if (!latest) return 'Belum ada pembayaran';
  return latest.status === 'Lunas' ? 'Lunas' : 'Perlu follow up';
}

function csvEscape(value) {
  const stringValue = String(value ?? '');
  if (/[",\n]/.test(stringValue)) return '"' + stringValue.replace(/"/g, '""') + '"';
  return stringValue;
}

function toCsv(rows) {
  return rows.map((row) => row.map(csvEscape).join(',')).join('\n');
}

function getLoginAttemptEntry(db, role, username) {
  const key = lockKey(role, username);
  const entry = db.loginAttempts[key] || { count: 0, lockedUntil: null, lastAttemptAt: null };
  db.loginAttempts[key] = entry;
  return entry;
}

function ensureLoginAllowed(db, role, username) {
  const entry = getLoginAttemptEntry(db, role, username);
  if (entry.lockedUntil && new Date(entry.lockedUntil).getTime() > Date.now()) {
    const seconds = Math.ceil((new Date(entry.lockedUntil).getTime() - Date.now()) / 1000);
    return `Terlalu banyak percobaan login. Coba lagi dalam ${seconds} detik`;
  }
  if (entry.lockedUntil && new Date(entry.lockedUntil).getTime() <= Date.now()) {
    entry.count = 0;
    entry.lockedUntil = null;
  }
  return null;
}

function recordLoginFailure(db, role, username) {
  const entry = getLoginAttemptEntry(db, role, username);
  entry.count += 1;
  entry.lastAttemptAt = new Date().toISOString();
  if (entry.count >= MAX_LOGIN_ATTEMPTS) {
    entry.lockedUntil = new Date(Date.now() + LOCKOUT_MS).toISOString();
  }
}

function resetLoginFailures(db, role, username) {
  const key = lockKey(role, username);
  delete db.loginAttempts[key];
}

function cleanAuditFilters(query = {}) {
  return {
    action: cleanLower(query.action || ''),
    actorRole: cleanLower(query.actorRole || ''),
    entityType: cleanLower(query.entityType || ''),
    search: cleanText(query.search || ''),
  };
}

function auditLogCsv(items) {
  return toCsv([
    ['Waktu', 'Role', 'Actor ID', 'Action', 'Entity Type', 'Entity ID', 'Detail'],
    ...items.map((item) => [
      item.createdAt || '',
      item.actorRole || '',
      item.actorId || '',
      item.action || '',
      item.entityType || '',
      item.entityId || '',
      JSON.stringify(item.details || {}),
    ])
  ]);
}

function formatDateLabel(value) {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value).slice(0, 10);
  return new Intl.DateTimeFormat('id-ID', { day: '2-digit', month: 'long', year: 'numeric' }).format(date);
}

function formatDateTimeLabel(value) {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return new Intl.DateTimeFormat('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function formatCurrencyLabel(amount = 0) {
  return new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', maximumFractionDigits: 0 }).format(Number(amount || 0));
}

function parseReportDateValue(value) {
  if (!value) return null;
  const source = String(value).trim();
  if (!source) return null;
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(source) ? `${source}T00:00:00` : source;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? null : date;
}

function startOfDay(date) {
  const next = new Date(date);
  next.setHours(0, 0, 0, 0);
  return next;
}

function endOfDay(date) {
  const next = new Date(date);
  next.setHours(23, 59, 59, 999);
  return next;
}

function addDays(date, amount) {
  const next = new Date(date);
  next.setDate(next.getDate() + amount);
  return next;
}

function resolveFinanceReportRange(query = {}) {
  const preset = cleanLower(query.range || 'this-month') || 'this-month';
  if (preset === 'all') return { preset: 'all', start: null, end: null, label: 'Semua data' };
  if (preset === 'this-month') {
    const rawMonth = cleanText(query.month || new Date().toISOString().slice(0, 7));
    const match = rawMonth.match(/^(\d{4})-(\d{2})$/);
    const base = match ? new Date(Number(match[1]), Number(match[2]) - 1, 1) : new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const lastDay = new Date(base.getFullYear(), base.getMonth() + 1, 0);
    return { preset: 'this-month', start: startOfDay(base), end: endOfDay(lastDay), label: base.toLocaleDateString('id-ID', { month: 'long', year: 'numeric' }) };
  }
  if (preset === 'custom') {
    const start = parseReportDateValue(cleanText(query.startDate));
    const end = parseReportDateValue(cleanText(query.endDate));
    if (!start || !end) return { error: 'Tanggal mulai dan akhir wajib diisi untuk rentang kustom' };
    if (start > end) return { error: 'Tanggal mulai tidak boleh melewati tanggal akhir' };
    return {
      preset: 'custom',
      start: startOfDay(start),
      end: endOfDay(end),
      label: `${formatDateLabel(start)} - ${formatDateLabel(end)}`,
    };
  }
  const dayMap = { '7d': 7, '14d': 14, '30d': 30, '90d': 90, '180d': 180, '365d': 365 };
  const totalDays = dayMap[preset];
  if (!totalDays) return { error: 'Rentang laporan tidak valid' };
  const today = new Date();
  const end = endOfDay(today);
  const start = startOfDay(addDays(today, -(totalDays - 1)));
  const labelMap = {
    '7d': '7 hari terakhir',
    '14d': '14 hari terakhir',
    '30d': '30 hari terakhir',
    '90d': '3 bulan terakhir',
    '180d': '6 bulan terakhir',
    '365d': '12 bulan terakhir',
  };
  return { preset, start, end, label: labelMap[preset] || `${totalDays} hari terakhir` };
}

function recordDateForRange(item = {}, kind = 'transaction') {
  if (kind === 'transaction') return parseReportDateValue(item.date || item.createdAt);
  return parseReportDateValue(item.createdAt || item.paidAt || item.date);
}

function filterFinanceCollectionByRange(items = [], rangeInfo, kind = 'transaction') {
  if (!rangeInfo?.start || !rangeInfo?.end) return items.slice();
  return items.filter((item) => {
    const when = recordDateForRange(item, kind);
    if (!when) return false;
    return when >= rangeInfo.start && when <= rangeInfo.end;
  });
}

function transactionSignedAmount(item = {}) {
  const amount = Number(item.amount || 0);
  return item.type === 'Pengeluaran' ? -amount : amount;
}

function sortTransactionsChronologically(items = []) {
  return items.slice().sort((a, b) => {
    const aDate = recordDateForRange(a, 'transaction');
    const bDate = recordDateForRange(b, 'transaction');
    const aTime = aDate ? aDate.getTime() : 0;
    const bTime = bDate ? bDate.getTime() : 0;
    if (aTime !== bTime) return aTime - bTime;
    const aCreated = new Date(a.createdAt || a.date || 0).getTime() || 0;
    const bCreated = new Date(b.createdAt || b.date || 0).getTime() || 0;
    if (aCreated !== bCreated) return aCreated - bCreated;
    return String(a.id || '').localeCompare(String(b.id || ''));
  });
}

function buildFinanceReportData(db, rangeInfo, filters = {}) {
  const finance = ensureFinanceShape(db);
  const allTransactions = sortTransactionsChronologically(finance.transactions || []);
  const openingBalance = allTransactions
    .filter((item) => {
      const when = recordDateForRange(item, 'transaction');
      return when && rangeInfo?.start && when < rangeInfo.start;
    })
    .reduce((sum, item) => sum + transactionSignedAmount(item), 0);
  const coachEarnings = filterFinanceCollectionByRange(finance.coachEarnings || [], rangeInfo, 'coach');
  const filteredBaseTransactions = filterFinanceCollectionByRange(finance.transactions || [], rangeInfo, 'transaction').filter((item) => {
    if (filters.category && filters.category !== 'Semua' && item.category !== filters.category) return false;
    const method = item.paymentMethod || item.method || 'Transfer Bank';
    if (filters.paymentMethod && filters.paymentMethod !== 'Semua' && method !== filters.paymentMethod) return false;
    return true;
  });
  const transactions = sortTransactionsChronologically(filteredBaseTransactions);
  let runningBalance = openingBalance;
  const transactionsWithBalance = transactions.map((item) => {
    const balanceBefore = runningBalance;
    runningBalance += transactionSignedAmount(item);
    return {
      ...item,
      saldoAwal: balanceBefore,
      sisaSaldo: runningBalance,
    };
  });
  const summary = getFinanceSummaryFromData({ coachEarnings, transactions: transactionsWithBalance });
  return {
    finance,
    coachEarnings,
    transactions: transactionsWithBalance,
    summary: {
      ...summary,
      openingBalance,
      closingBalance: runningBalance,
    },
    rangeInfo,
  };
}

function financeReportCsv(reportData) {
  const { summary, transactions, coachEarnings, rangeInfo } = reportData;
  return toCsv([
    ['Laporan Keuangan SwimBangar'],
    ['Periode', rangeInfo?.label || 'Semua data'],
    ['Dibuat oleh', 'Admin / Finance'],
    ['Dibuat pada', formatDateTimeLabel(new Date())],
    [],
    ['Ringkasan'],
    ['Saldo Awal', formatCurrencyLabel(summary.openingBalance)],
    ['Kas Masuk', formatCurrencyLabel(summary.cashInTotal)],
    ['Kas Keluar', formatCurrencyLabel(summary.cashOutTotal)],
    ['Sisa Saldo', formatCurrencyLabel(summary.closingBalance)],
    ['Perubahan Bersih Periode', formatCurrencyLabel(summary.netCash)],
    ['Pendapatan Coach Belum Dibayar', formatCurrencyLabel(summary.coachPendingTotal)],
    ['Pendapatan Coach Sudah Dibayar', formatCurrencyLabel(summary.coachPaidTotal)],
    [],
    ['Transaksi Kas'],
    ['Tanggal', 'Keterangan', 'Kategori', 'Tipe', 'Metode bayar', 'Nominal', 'Status', 'Saldo Awal', 'Sisa Saldo', 'Sumber'],
    ...transactions.map((item) => [
      item.date || item.createdAt || '',
      item.description || '',
      item.category || '',
      item.type || '',
      item.paymentMethod || 'Transfer Bank',
      Number(item.amount || 0),
      item.status || 'Lunas',
      Number(item.saldoAwal || 0),
      Number(item.sisaSaldo || 0),
      item.source === 'coach_payment' ? 'Otomatis pembayaran coach' : 'Input manual',
    ]),
    [],
    ['Pendapatan Coach'],
    ['Tanggal Input', 'Coach', 'Periode', 'Catatan', 'Nominal', 'Status', 'Tanggal Dibayar'],
    ...coachEarnings.map((item) => [
      item.createdAt || '',
      item.coachName || '',
      item.month || '',
      item.notes || '',
      Number(item.amount || 0),
      item.status || '',
      item.paidAt || '',
    ]),
  ]);
}

async function createFinanceWorkbook(reportData) {
  const { summary, transactions, coachEarnings, rangeInfo } = reportData;
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'OpenAI';
  workbook.company = 'Swim Bangar';
  workbook.created = new Date();
  workbook.modified = new Date();
  workbook.properties.date1904 = false;

  const palette = {
    navy: '0F3D66',
    blue: '1E88E5',
    lightBlue: 'EAF4FF',
    teal: '0EA5A4',
    green: '16A34A',
    amber: 'D97706',
    red: 'DC2626',
    white: 'FFFFFF',
    border: 'D7E2EE',
    text: '1F2937',
    muted: '64748B',
    soft: 'F8FBFF',
  };

  const applyThinBorder = (cell) => {
    cell.border = { top: { style: 'thin', color: { argb: palette.border } }, left: { style: 'thin', color: { argb: palette.border } }, bottom: { style: 'thin', color: { argb: palette.border } }, right: { style: 'thin', color: { argb: palette.border } } };
  };

  const styleHeader = (row) => {
    row.eachCell((cell) => {
      cell.font = { bold: true, color: { argb: palette.white }, size: 11 };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: palette.navy } };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      applyThinBorder(cell);
    });
    row.height = 22;
  };

  const styleBodyRow = (row, numberColumns = []) => {
    row.eachCell((cell, colNumber) => {
      cell.alignment = { vertical: 'top', horizontal: numberColumns.includes(colNumber) ? 'right' : 'left', wrapText: true };
      cell.font = { size: 10, color: { argb: palette.text } };
      applyThinBorder(cell);
    });
  };

  const formatCurrencyColumn = (sheet, colKey) => {
    sheet.getColumn(colKey).numFmt = '[$Rp-421] #,##0';
  };

  const summarySheet = workbook.addWorksheet('Ringkasan');
  summarySheet.views = [{ showGridLines: false }];
  summarySheet.mergeCells('A1:F1');
  summarySheet.getCell('A1').value = 'LAPORAN KEUANGAN SWIMBANGAR';
  summarySheet.getCell('A1').font = { size: 18, bold: true, color: { argb: palette.navy } };
  summarySheet.getCell('A1').alignment = { horizontal: 'left', vertical: 'middle' };
  summarySheet.mergeCells('A2:F2');
  summarySheet.getCell('A2').value = `Periode: ${rangeInfo?.label || 'Semua data'} • Dibuat oleh: Admin / Finance • Dibuat ${formatDateTimeLabel(new Date())}`;
  summarySheet.getCell('A2').font = { size: 10, color: { argb: palette.muted } };

  const statRows = [
    ['Saldo Awal', summary.openingBalance, palette.blue],
    ['Kas Masuk', summary.cashInTotal, palette.blue],
    ['Kas Keluar', summary.cashOutTotal, palette.red],
    ['Sisa Saldo', summary.closingBalance, palette.teal],
    ['Perubahan Bersih Periode', summary.netCash, palette.teal],
    ['Pendapatan Coach Belum Dibayar', summary.coachPendingTotal, palette.amber],
    ['Pendapatan Coach Sudah Dibayar', summary.coachPaidTotal, palette.green],
  ];

  statRows.forEach((item, index) => {
    const rowNumber = 4 + index * 2;
    summarySheet.mergeCells(`A${rowNumber}:C${rowNumber}`);
    summarySheet.mergeCells(`D${rowNumber}:F${rowNumber}`);
    const labelCell = summarySheet.getCell(`A${rowNumber}`);
    const valueCell = summarySheet.getCell(`D${rowNumber}`);
    labelCell.value = item[0];
    valueCell.value = Number(item[1] || 0);
    labelCell.font = { bold: true, size: 11, color: { argb: palette.text } };
    valueCell.font = { bold: true, size: 13, color: { argb: item[2] } };
    valueCell.numFmt = '[$Rp-421] #,##0';
    [labelCell, valueCell].forEach((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: palette.lightBlue } };
      cell.alignment = { vertical: 'middle', horizontal: cell === valueCell ? 'right' : 'left' };
      applyThinBorder(cell);
    });
    summarySheet.getRow(rowNumber).height = 24;
  });

  summarySheet.getCell('A19').value = 'Rincian cepat';
  summarySheet.getCell('A19').font = { bold: true, size: 12, color: { argb: palette.navy } };
  const quickRows = [
    ['Jumlah transaksi pendapatan', summary.incomeCount],
    ['Jumlah transaksi pengeluaran', summary.expenseCount],
    ['Item coach belum dibayar', summary.pendingCoachCount],
    ['Item coach sudah dibayar', summary.paidCoachCount],
  ];
  quickRows.forEach((item, idx) => {
    const row = summarySheet.getRow(20 + idx);
    row.getCell(1).value = item[0];
    row.getCell(2).value = item[1];
    styleBodyRow(row, [2]);
  });
  summarySheet.columns = [
    { width: 32 },
    { width: 18 },
    { width: 16 },
    { width: 18 },
    { width: 16 },
    { width: 16 },
  ];

  const trxSheet = workbook.addWorksheet('Kas Masuk Keluar');
  trxSheet.columns = [
    { header: 'Tanggal', key: 'date', width: 15 },
    { header: 'Keterangan', key: 'description', width: 42 },
    { header: 'Kategori', key: 'category', width: 24 },
    { header: 'Tipe', key: 'type', width: 15 },
    { header: 'Metode bayar', key: 'paymentMethod', width: 18 },
    { header: 'Nominal', key: 'amount', width: 16 },
    { header: 'Status', key: 'status', width: 16 },
    { header: 'Saldo Awal', key: 'saldoAwal', width: 16 },
    { header: 'Sisa Saldo', key: 'sisaSaldo', width: 16 },
    { header: 'Sumber', key: 'source', width: 24 },
  ];
  styleHeader(trxSheet.getRow(1));
  transactions.forEach((item) => {
    const row = trxSheet.addRow({
      date: item.date || String(item.createdAt || '').slice(0, 10),
      description: item.description || '-',
      category: item.category || '-',
      type: item.type || '-',
      paymentMethod: item.paymentMethod || 'Transfer Bank',
      amount: Number(item.amount || 0),
      status: item.status || 'Lunas',
      saldoAwal: Number(item.saldoAwal || 0),
      sisaSaldo: Number(item.sisaSaldo || 0),
      source: item.source === 'coach_payment' ? 'Otomatis pembayaran coach' : 'Input manual',
    });
    styleBodyRow(row, [6, 8, 9]);
    row.getCell(4).font = { bold: true, color: { argb: item.type === 'Pendapatan' ? palette.green : palette.red } };
    row.getCell(7).font = { bold: true, color: { argb: (item.status || 'Lunas') === 'Belum Lunas' ? palette.amber : palette.blue } };
  });
  trxSheet.autoFilter = 'A1:J1';
  formatCurrencyColumn(trxSheet, 6);
  formatCurrencyColumn(trxSheet, 8);
  formatCurrencyColumn(trxSheet, 9);

  const coachSheet = workbook.addWorksheet('Pendapatan Coach');
  coachSheet.columns = [
    { header: 'Tanggal Input', key: 'createdAt', width: 18 },
    { header: 'Coach', key: 'coachName', width: 24 },
    { header: 'Periode', key: 'month', width: 18 },
    { header: 'Catatan', key: 'notes', width: 34 },
    { header: 'Nominal', key: 'amount', width: 16 },
    { header: 'Status', key: 'status', width: 18 },
    { header: 'Tanggal Dibayar', key: 'paidAt', width: 18 },
  ];
  styleHeader(coachSheet.getRow(1));
  coachEarnings.forEach((item) => {
    const row = coachSheet.addRow({
      createdAt: item.createdAt ? formatDateTimeLabel(item.createdAt) : '-',
      coachName: item.coachName || '-',
      month: item.month || '-',
      notes: item.notes || '-',
      amount: Number(item.amount || 0),
      status: item.status || 'Belum Dibayar',
      paidAt: item.paidAt ? formatDateTimeLabel(item.paidAt) : '-',
    });
    styleBodyRow(row, [5]);
    row.getCell(6).font = { bold: true, color: { argb: item.status === 'Dibayar' ? palette.green : palette.amber } };
  });
  coachSheet.autoFilter = 'A1:G1';
  formatCurrencyColumn(coachSheet, 5);

  [trxSheet, coachSheet].forEach((sheet) => {
    sheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      if (rowNumber % 2 === 0) {
        row.eachCell((cell) => {
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: palette.soft } };
        });
      }
    });
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
  });

  return workbook;
}

app.get('/api/health', (_, res) => res.json({ ok: true, storage: DB_PROVIDER, auth: 'pbkdf2-session', audit: true, monitoring: true }));

app.post('/api/login', wrap(async (req, res) => {
  const { role, username, password } = req.body || {};
  const db = await readDb();
  const uname = cleanLower(username);
  const pwd = cleanText(password);
  const requestedRole = cleanLower(role || '');
  const roleKey = requestedRole || 'auto';
  const lockMessage = ensureLoginAllowed(db, roleKey, uname);
  if (lockMessage) {
    await writeDb(db);
    return res.status(429).json({ error: lockMessage });
  }

  let detectedRole = requestedRole || null;
  let user = null;
  let userId = null;

  const tryAdmin = () => {
    if (uname === db.accounts.admin.username && verifyPassword(db.accounts.admin.password, pwd)) {
      detectedRole = 'admin';
      user = { name: db.accounts.admin.name };
      userId = 'admin';
      return true;
    }
    return false;
  };

  const tryFinance = () => {
    const finance = db.accounts.finance || {};
    if (finance.username === uname && verifyPassword(finance.password, pwd)) {
      detectedRole = 'finance';
      user = { id: finance.id || 'finance', name: finance.name || 'Finance Swim Bangar', status: finance.status || 'Aktif' };
      userId = finance.id || 'finance';
      return true;
    }
    return false;
  };

  const tryCoach = () => {
    const coach = db.accounts.coaches.find((c) => c.username === uname && verifyPassword(c.password, pwd));
    if (!coach) return false;
    if ((coach.status || 'Aktif') !== 'Aktif') {
      detectedRole = 'coach';
      return res.status(403).json({ error: 'Akun coach sedang nonaktif' });
    }
    detectedRole = 'coach';
    user = { id: coach.id, name: coach.name, status: coach.status || 'Aktif' };
    userId = coach.id;
    return true;
  };

  const tryStudent = () => {
    const student = db.students.find((s) => s.username === uname && verifyPassword(s.password, pwd));
    if (student) {
      detectedRole = 'student';
      user = { id: student.id, name: student.name };
      userId = student.id;
      return true;
    }
    return false;
  };

  if (requestedRole) {
    if (requestedRole === 'admin') tryAdmin();
    else if (requestedRole === 'finance') tryFinance();
    else if (requestedRole === 'coach') {
      const coachResult = tryCoach();
      if (coachResult?.statusCode === 403) return coachResult;
    } else if (requestedRole === 'student') tryStudent();
  } else {
    if (!tryAdmin() && !tryFinance()) {
      const coachResult = tryCoach();
      if (coachResult?.statusCode === 403) return coachResult;
      if (!user) tryStudent();
    }
  }

  if (!user || !detectedRole) {
    recordLoginFailure(db, roleKey, uname);
    await writeDb(db);
    return res.status(401).json({ error: 'Login gagal' });
  }

  resetLoginFailures(db, roleKey, uname);
  if (requestedRole && requestedRole !== detectedRole) {
    resetLoginFailures(db, requestedRole, uname);
  }
  resetLoginFailures(db, detectedRole, uname);
  db.sessions = db.sessions.filter((s) => !(s.role === detectedRole && s.userId === userId));
  const session = createSession(detectedRole, userId);
  db.sessions.push(session);
  await writeDb(db);
  await auditLog({ actorRole: detectedRole, actorId: userId, action: 'login', entityType: 'session', entityId: session.token, details: { username: uname } });
  res.json({ token: session.token, expiresAt: session.expiresAt, user: { role: detectedRole, ...user } });
}));

app.post('/api/logout', auth, wrap(async (req, res) => {
  const db = req.db;
  db.sessions = db.sessions.filter((s) => s.token !== req.session.token);
  await writeDb(db);
  await logAction(req, 'logout', 'session', req.session.token, {});
  res.json({ ok: true });
}));

app.get('/api/bootstrap', auth, wrap(async (req, res) => {
  const db = req.db;
  const students = getVisibleStudents(db, req.session);
  const coaches = ['admin', 'finance'].includes(req.session.role) ? db.accounts.coaches.map(publicCoach) : [];
  let financeSummary = null;
  let finance = { coachEarnings: [], transactions: [] };

  if (['admin', 'finance'].includes(req.session.role)) {
    financeSummary = getFinanceSummary(db);
    finance = ensureFinanceShape(db);
  } else if (req.session.role === 'coach') {
    const coach = db.accounts.coaches.find((c) => c.id === req.session.userId);
    const coachFinance = getCoachFinanceView(db, coach);
    financeSummary = coachFinance.summary;
    finance = { coachEarnings: coachFinance.coachEarnings, transactions: [] };
  }

  res.json({
    session: req.session,
    user: getCurrentUser(db, req.session),
    students,
    coaches,
    finance,
    financeSummary,
    invoiceSettings: req.session.role === 'admin' ? getInvoiceSettings(db) : null,
    meta: { storage: db.meta?.storage || DB_PROVIDER, security: 'hashed-passwords', audit: 'enabled' },
    auditLogs: req.session.role === 'admin' ? await readAuditLogs(20) : [],
  });
}));


app.post('/api/reset', auth, wrap(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  await resetDb();
  await logAction(req, 'reset', 'system', 'database', { storage: DB_PROVIDER });
  res.json({ ok: true });
}));

app.get('/api/invoice-settings', auth, wrap(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  res.json(getInvoiceSettings(req.db));
}));

app.put('/api/invoice-settings', auth, wrap(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const db = req.db;
  db.invoiceSettings = sanitizeInvoiceSettings(req.body || {});
  await writeDb(db);
  await logAction(req, 'update', 'invoice-settings', 'default', { companyName: db.invoiceSettings.companyName, companyPhone: db.invoiceSettings.companyPhone });
  res.json(db.invoiceSettings);
}));

app.post('/api/coaches', auth, wrap(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const db = req.db;
  const validated = validateCoachPayload(db, req.body || {});
  if (validated.error) return validationError(res, validated.error);
  const payload = validated.value;
  const coach = {
    id: nextId('C'),
    username: payload.username,
    password: hashPassword(payload.password || 'coach123'),
    name: payload.name,
    phone: payload.phone,
    notes: payload.notes,
    status: payload.status,
    assignedStudentIds: payload.assignedStudentIds || [],
    unavailableSlots: payload.unavailableSlots || [],
  };
  syncCoachAssignments(db, coach);
  db.accounts.coaches.unshift(coach);
  await writeDb(db);
  await logAction(req, 'create', 'coach', coach.id, { name: coach.name, assignedStudentIds: coach.assignedStudentIds });
  res.status(201).json(publicCoach(coach));
}));

app.put('/api/coaches/:id', auth, wrap(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const db = req.db;
  const coach = db.accounts.coaches.find((item) => item.id === req.params.id);
  if (!coach) return res.status(404).json({ error: 'Coach tidak ditemukan' });
  const oldName = coach.name;
  const oldAssignedIds = [...(coach.assignedStudentIds || [])];
  const validated = validateCoachPayload(db, req.body || {}, coach);
  if (validated.error) return validationError(res, validated.error);
  const payload = validated.value;
  Object.assign(coach, {
    username: payload.username,
    name: payload.name,
    phone: payload.phone,
    notes: payload.notes,
    status: payload.status,
    assignedStudentIds: payload.assignedStudentIds || [],
    unavailableSlots: payload.unavailableSlots || [],
  });
  if (payload.password) coach.password = hashPassword(payload.password);
  if (oldName !== coach.name) {
    db.students.forEach((student) => {
      if (student.coach === oldName) student.coach = coach.name;
    });
  }
  db.students.forEach((student) => {
    if (oldAssignedIds.includes(student.id) && !(coach.assignedStudentIds || []).includes(student.id) && student.coach === coach.name) {
      student.coach = 'Belum ditentukan';
    }
  });
  syncCoachAssignments(db, coach);
  await writeDb(db);
  await logAction(req, 'update', 'coach', coach.id, { name: coach.name, assignedStudentIds: coach.assignedStudentIds, status: coach.status });
  res.json(publicCoach(coach));
}));


app.put('/api/coaches/me/unavailable-slots', auth, wrap(async (req, res) => {
  if (req.session.role !== 'coach') return res.status(403).json({ error: 'Forbidden' });
  const db = req.db;
  const coach = db.accounts.coaches.find((item) => item.id === req.session.userId);
  if (!coach) return res.status(404).json({ error: 'Coach tidak ditemukan' });
  const incomingSlots = Array.isArray(req.body?.unavailableSlots) ? req.body.unavailableSlots : [];
  const normalizedSlots = incomingSlots.map((slot) => ({
    id: cleanText(slot?.id) || nextId('OFF'),
    day: cleanText(slot?.day),
    time: cleanText(slot?.time),
    note: cleanText(slot?.note, 'Coach tidak melatih'),
  })).filter((slot) => slot.day && slot.time);
  coach.unavailableSlots = normalizedSlots;
  await writeDb(db);
  await logAction(req, 'update', 'coach-unavailable-slots', coach.id, { total: normalizedSlots.length });
  res.json(publicCoach(coach));
}));

app.post('/api/coaches/:id/reset-password', auth, wrap(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const db = req.db;
  const coach = db.accounts.coaches.find((item) => item.id === req.params.id);
  if (!coach) return res.status(404).json({ error: 'Coach tidak ditemukan' });
  const nextPassword = String(req.body?.password || 'coach123').trim();
  if (nextPassword.length < 6) return validationError(res, 'Password coach minimal 6 karakter');
  coach.password = hashPassword(nextPassword);
  db.sessions = db.sessions.filter((session) => !(session.role === 'coach' && session.userId === coach.id));
  await writeDb(db);
  await logAction(req, 'update', 'coach-password', coach.id, {});
  res.json({ ok: true });
}));

app.post('/api/coaches/:id/toggle-status', auth, wrap(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const db = req.db;
  const coach = db.accounts.coaches.find((item) => item.id === req.params.id);
  if (!coach) return res.status(404).json({ error: 'Coach tidak ditemukan' });
  coach.status = (coach.status || 'Aktif') === 'Aktif' ? 'Nonaktif' : 'Aktif';
  if (coach.status !== 'Aktif') db.sessions = db.sessions.filter((session) => !(session.role === 'coach' && session.userId === coach.id));
  await writeDb(db);
  await logAction(req, 'update', 'coach-status', coach.id, { status: coach.status });
  res.json(publicCoach(coach));
}));

app.delete('/api/coaches/:id', auth, wrap(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const db = req.db;
  const coach = db.accounts.coaches.find((item) => item.id === req.params.id);
  if (!coach) return res.status(404).json({ error: 'Coach tidak ditemukan' });
  removeCoachAssignments(db, coach);
  ensureFinanceShape(db);
  db.finance.coachEarnings = (db.finance.coachEarnings || []).map((item) => {
    if (coachIdentityMatches(item, coach)) {
      return { ...item, coachId: '', coachName: item.coachName || coach.name || 'Coach dihapus' };
    }
    return item;
  });
  db.accounts.coaches = db.accounts.coaches.filter((item) => item.id !== coach.id);
  db.sessions = db.sessions.filter((session) => !(session.role === 'coach' && session.userId === coach.id));
  await writeDb(db);
  await logAction(req, 'delete', 'coach', coach.id, { name: coach.name });
  res.json({ ok: true });
}));

app.post('/api/students', auth, wrap(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const db = req.db;
  const validated = validateStudentPayload(db, req.body || {});
  if (validated.error) return validationError(res, validated.error);
  const payload = validated.value;
  const student = {
    id: nextId('std-'),
    username: payload.username,
    password: hashPassword(payload.password || '123456'),
    name: payload.name,
    level: payload.level,
    status: payload.status,
    coach: payload.coach,
    parent: payload.parent,
    phone: payload.phone,
    address: payload.address,
    joinDate: new Date().toISOString().slice(0, 10),
    pool: payload.pool,
    packageName: payload.packageName,
    packageSessionTotal: payload.packageSessionTotal,
    trainingCategory: payload.trainingCategory,
    monthlyFee: payload.monthlyFee,
    notes: payload.notes,
    schedule: [],
    attendance: [],
    programs: [],
    development: [],
    payments: [],
    notifications: [],
  };
  syncStudentPackageProgress(student);
  db.students.unshift(student);
  const coach = db.accounts.coaches.find((c) => c.name === payload.coach);
  if (coach) {
    coach.assignedStudentIds ||= [];
    if (!coach.assignedStudentIds.includes(student.id)) coach.assignedStudentIds.push(student.id);
  }
  await writeDb(db);
  await logAction(req, 'create', 'student', student.id, { name: student.name, coach: student.coach });
  res.status(201).json(publicStudent(student));
}));

app.put('/api/students/:id', auth, wrap(async (req, res) => {
  const db = req.db;
  const student = findStudentOr404(req, res);
  if (!student) return;
  if (!requireStudentManager(req, res, student)) return;
  const validated = validateStudentPayload(db, req.body || {}, student);
  if (validated.error) return validationError(res, validated.error);
  const oldCoachName = student.coach;
  const { password, ...safePayload } = validated.value;

  if (req.session.role === 'coach') {
    Object.assign(student, {
      name: safePayload.name,
      level: safePayload.level,
      status: safePayload.status,
      parent: safePayload.parent,
      phone: safePayload.phone,
      address: safePayload.address,
      pool: safePayload.pool,
      packageName: safePayload.packageName,
      packageSessionTotal: safePayload.packageSessionTotal,
      notes: safePayload.notes,
      monthlyFee: safePayload.monthlyFee,
    });
  } else {
    Object.assign(student, safePayload);
    if (password) student.password = hashPassword(password);
    if (oldCoachName !== student.coach) {
      db.accounts.coaches.forEach((coach) => {
        coach.assignedStudentIds = (coach.assignedStudentIds || []).filter((id) => id !== student.id);
        if (coach.name === student.coach) coach.assignedStudentIds.push(student.id);
      });
    }
  }

  const activeCycle = ensureStudentPackageState(student);
  if (activeCycle) {
    activeCycle.label = student.packageName;
    activeCycle.totalSessions = parsePackageSessionTotal(student.packageName, student.packageSessionTotal || activeCycle.totalSessions || 0);
  }
  syncStudentPackageProgress(student);
  await writeDb(db);
  await logAction(req, 'update', 'student', student.id, { name: student.name, coach: student.coach, managedBy: req.session.role });
  res.json(publicStudent(student));
}));

app.delete('/api/students/:id', auth, wrap(async (req, res) => {
  const db = req.db;
  const student = findStudentOr404(req, res);
  if (!student) return;
  if (!requireStudentManager(req, res, student)) return;
  db.students = db.students.filter((s) => s.id !== student.id);
  db.accounts.coaches.forEach((coach) => {
    coach.assignedStudentIds = (coach.assignedStudentIds || []).filter((id) => id !== student.id);
  });
  db.sessions = db.sessions.filter((s) => !(s.role === 'student' && s.userId === student.id));
  await writeDb(db);
  await logAction(req, 'delete', 'student', student.id, { name: student.name, managedBy: req.session.role });
  res.json({ ok: true });
}));

app.post('/api/students/:id/attendance', auth, wrap(async (req, res) => {
  const db = req.db;
  const student = findStudentOr404(req, res);
  if (!student) return;
  if (!canAccessStudent(req, student) || req.session.role !== 'admin') return res.status(403).json({ error: 'Hanya admin yang dapat mencatat absensi' });
  const validated = validateAttendance(req.body || {});
  if (validated.error) return validationError(res, validated.error);
  const activeCycle = ensureStudentPackageState(student);
  const record = { id: nextId('att-'), packageCycleId: validated.value.status === 'Hadir' ? activeCycle?.id || '' : '', ...validated.value };
  student.attendance.unshift(record);
  syncStudentPackageProgress(student);
  addNotification(student, 'Absensi', `Status ${record.status} dicatat untuk ${record.date}.`);
  await writeDb(db);
  await logAction(req, 'create', 'attendance', record.id, { studentId: student.id, status: record.status });
  res.status(201).json(record);
}));

app.get('/api/students/:id/payment/:paymentId/invoice.pdf', auth, wrap(async (req, res) => {
  const student = findStudentOr404(req, res);
  if (!student) return;
  if (!canAccessStudent(req, student)) return res.status(403).json({ error: 'Forbidden' });
  const payment = findPaymentRecord(student, req.params.paymentId);
  if (!payment) return res.status(404).json({ error: 'Data pembayaran tidak ditemukan' });
  const invoice = buildInvoiceData(student, payment, req.db);
  streamInvoicePdf(res, invoice);
}));


app.post('/api/students/:id/package-refill', auth, wrap(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const db = req.db;
  const student = findStudentOr404(req, res);
  if (!student) return;
  const packageSessionTotal = Number(req.body?.packageSessionTotal || 0);
  const packageName = cleanText(req.body?.packageName, student.packageName || '-');
  if (packageSessionTotal <= 0) return validationError(res, 'Jumlah paket baru wajib lebih dari 0');
  const nextCycle = startNewPackageCycle(student, packageName, packageSessionTotal, { resetReason: 'refill' });
  addNotification(student, 'Paket', `Paket baru ${nextCycle.label} berhasil diisi ulang.`);
  syncStudentPackageProgress(student);
  await writeDb(db);
  await logAction(req, 'refill', 'package', nextCycle.id, { studentId: student.id, packageName: nextCycle.label, packageSessionTotal: nextCycle.totalSessions });
  res.json(publicStudent(student));
}));

app.post('/api/students/:id/package-reset', auth, wrap(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const db = req.db;
  const student = findStudentOr404(req, res);
  if (!student) return;
  const activeCycle = ensureStudentPackageState(student);
  const packageName = cleanText(req.body?.packageName, activeCycle?.label || student.packageName || '-');
  const packageSessionTotal = Number(req.body?.packageSessionTotal || activeCycle?.totalSessions || student.packageSessionTotal || 0);
  if (packageSessionTotal <= 0) return validationError(res, 'Jumlah paket reset wajib lebih dari 0');
  const nextCycle = startNewPackageCycle(student, packageName, packageSessionTotal, { resetReason: 'manual-reset' });
  addNotification(student, 'Paket', `Paket ${nextCycle.label} berhasil direset ulang.`);
  syncStudentPackageProgress(student);
  await writeDb(db);
  await logAction(req, 'reset', 'package', nextCycle.id, { studentId: student.id, packageName: nextCycle.label, packageSessionTotal: nextCycle.totalSessions });
  res.json(publicStudent(student));
}));

app.post('/api/students/:id/schedule', auth, wrap(async (req, res) => {
  const db = req.db;
  const student = findStudentOr404(req, res);
  if (!student) return;
  if (req.session.role !== 'admin') return res.status(403).json({ error: 'Hanya admin yang dapat menambah jadwal coach' });
  if (!canAccessStudent(req, student)) return res.status(403).json({ error: 'Forbidden' });
  const validated = validateSchedule(req.body || {});
  if (validated.error) return validationError(res, validated.error);
  const slotDay = String(validated.value.day || '').trim();
  const slotHour = String(validated.value.time || '').match(/(\d{1,2})[.:](\d{2})/);
  const normalizedHour = slotHour ? `${String(Number(slotHour[1])).padStart(2, '0')}:${slotHour[2]}` : String(validated.value.time || '').trim();
  const duplicateForStudent = (student.schedule || []).some((item) => {
    const itemHour = String(item.time || "").match(/(\d{1,2})[.:](\d{2})/);
    const normalizedItemHour = itemHour ? `${String(Number(itemHour[1])).padStart(2, '0')}:${itemHour[2]}` : String(item.time || "").trim();
    return String(item.day || "").trim() === slotDay && normalizedItemHour === normalizedHour;
  });
  if (duplicateForStudent) return validationError(res, `${student.name} sudah punya jadwal di slot ${slotDay} ${normalizedHour}`);
  const assignedCoach = (db.accounts?.coaches || []).find((coach) => (coach.assignedStudentIds || []).includes(student.id) || String(student.coach || '').trim().toLowerCase() === String(coach.name || '').trim().toLowerCase());
  const blockedSlot = (assignedCoach?.unavailableSlots || []).find((slot) => String(slot.day || '').trim() === slotDay && String(slot.time || '').trim() === normalizedHour);
  if (blockedSlot) return validationError(res, `Coach ${assignedCoach.name || ''} ditandai tidak melatih di slot ${slotDay} ${normalizedHour}`.trim());
  const record = { id: nextId('sch-'), ...validated.value };
  student.schedule.push(record);
  addNotification(student, 'Jadwal', `Jadwal baru ${record.day} ${record.time} telah ditambahkan.`);
  await writeDb(db);
  await logAction(req, 'create', 'schedule', record.id, { studentId: student.id, day: record.day, time: record.time });
  res.status(201).json(record);
}));

app.post('/api/students/:id/program', auth, wrap(async (req, res) => {
  const db = req.db;
  const student = findStudentOr404(req, res);
  if (!student) return;
  if (!canAccessStudent(req, student) || req.session.role === 'student') return res.status(403).json({ error: 'Forbidden' });
  const validated = validateProgram(req.body || {});
  if (validated.error) return validationError(res, validated.error);
  const record = { id: nextId('prg-'), ...validated.value };
  student.programs.unshift(record);
  addNotification(student, 'Program', `Program ${record.name} ditambahkan dengan target ${record.target}.`);
  await writeDb(db);
  await logAction(req, 'create', 'program', record.id, { studentId: student.id, name: record.name });
  res.status(201).json(record);
}));

app.post('/api/students/:id/development', auth, wrap(async (req, res) => {
  const db = req.db;
  const student = findStudentOr404(req, res);
  if (!student) return;
  if (!canAccessStudent(req, student) || req.session.role === 'student') return res.status(403).json({ error: 'Forbidden' });
  const validated = validateDevelopment(req.body || {});
  if (validated.error) return validationError(res, validated.error);
  const coach = req.session.role === 'coach' ? req.db.accounts.coaches.find((c) => c.id === req.session.userId) : null;
  const record = {
    id: nextId('dev-'),
    coachId: coach?.id || '',
    coachName: coach?.name || student.coach || '',
    createdAt: new Date().toISOString(),
    ...validated.value,
  };
  student.development.unshift(record);
  addNotification(student, 'Perkembangan', `${record.date} • ${record.title}: ${record.note}`);
  await writeDb(db);
  await logAction(req, 'create', 'development', record.id, { studentId: student.id, title: record.title });
  res.status(201).json(record);
}));

app.post('/api/students/:id/payment', auth, wrap(async (req, res) => {
  const db = req.db;
  const student = findStudentOr404(req, res);
  if (!student) return;
  if (!canAccessStudent(req, student) || req.session.role === 'student') return res.status(403).json({ error: 'Forbidden' });
  const validated = validatePayment(req.body || {});
  if (validated.error) return validationError(res, validated.error);
  const record = { id: nextId('pay-'), createdAt: new Date().toISOString(), ...validated.value };
  student.payments.unshift(record);
  addNotification(student, 'Pembayaran', `Pembayaran ${record.month} sebesar ${record.amount} berstatus ${record.status}.`);
  await writeDb(db);
  await logAction(req, 'create', 'payment', record.id, { studentId: student.id, month: record.month, status: record.status, amount: record.amount });
  res.status(201).json(record);
}));


function formatInvoiceDate(value = new Date()) {
  try {
    return new Intl.DateTimeFormat('id-ID', { day: '2-digit', month: '2-digit', year: 'numeric' }).format(new Date(value));
  } catch {
    return String(value || '');
  }
}

function formatCurrency(value = 0) {
  return new Intl.NumberFormat('id-ID').format(Number(value || 0));
}

function formatCurrencyRupiah(value = 0) {
  return `Rp ${formatCurrency(value || 0)}`;
}

function findPaymentRecord(student, paymentId) {
  return (student?.payments || []).find((item) => item.id === paymentId);
}

function buildInvoiceData(student = {}, payment = {}, db = {}) {
  const settings = getInvoiceSettings(db);
  const normalizedStatus = cleanText(payment.status || 'Lunas') || 'Lunas';
  const createdAt = payment.createdAt || new Date();
  const createdDate = new Date(createdAt);
  const year = Number.isNaN(createdDate.getTime()) ? new Date().getFullYear() : createdDate.getFullYear();
  const monthNumber = String((Number.isNaN(createdDate.getTime()) ? new Date() : createdDate).getMonth() + 1).padStart(2, '0');
  const numericPaymentId = String(payment.id || '').replace(/\D+/g, '').slice(-4) || '0001';
  const invoiceSequence = numericPaymentId.padStart(4, '0');
  const normalizedItems = Array.isArray(payment.invoiceItems)
    ? payment.invoiceItems
        .map((item) => ({
          description: cleanText(item?.description || item?.name || ''),
          amount: Number(item?.amount || 0),
        }))
        .filter((item) => item.description && item.amount > 0)
        .slice(0, 12)
    : [];
  const fallbackDescription = cleanText(payment.description || `${normalizedStatus} ${payment.month || ''}`.trim() || 'Pembayaran kelas') || 'Pembayaran kelas';
  const items = normalizedItems.length ? normalizedItems : [{ description: fallbackDescription, amount: Number(payment.amount || 0) }];
  const amount = items.reduce((sum, item) => sum + Number(item.amount || 0), 0);
  return {
    invoiceNumber: `INV/${year}/${monthNumber}/${invoiceSequence}`,
    date: formatInvoiceDate(createdAt),
    studentName: cleanText(student.name || '-'),
    program: cleanText(student.packageName || student.trainingCategoryLabel || student.trainingCategory || '-') || '-',
    description: fallbackDescription,
    month: cleanText(payment.month || '-'),
    amount,
    amountText: formatCurrencyRupiah(amount),
    method: cleanText(payment.method || '-'),
    status: normalizedStatus,
    items,
    companyName: cleanText(settings.companyName || process.env.INVOICE_COMPANY_NAME || DEFAULT_INVOICE_SETTINGS.companyName),
    companyTagline: cleanText(settings.companyTagline || process.env.INVOICE_COMPANY_TAGLINE || DEFAULT_INVOICE_SETTINGS.companyTagline),
    companyAddress: cleanText(settings.companyAddress || process.env.INVOICE_COMPANY_ADDRESS || DEFAULT_INVOICE_SETTINGS.companyAddress),
    companyEmail: cleanText(settings.companyEmail || process.env.INVOICE_COMPANY_EMAIL || DEFAULT_INVOICE_SETTINGS.companyEmail),
    companyPhone: cleanText(settings.companyPhone || process.env.INVOICE_COMPANY_PHONE || DEFAULT_INVOICE_SETTINGS.companyPhone),
    bankName: cleanText(payment.bankName || settings.bankName || process.env.INVOICE_BANK_NAME || ''),
    bankAccountNumber: cleanText(payment.bankAccountNumber || settings.bankAccountNumber || process.env.INVOICE_BANK_ACCOUNT || ''),
    bankAccountName: cleanText(payment.bankAccountName || settings.bankAccountName || process.env.INVOICE_BANK_HOLDER || ''),
    note: cleanText(settings.footerNote || process.env.INVOICE_FOOTER_NOTE || DEFAULT_INVOICE_SETTINGS.footerNote),
  };
}

function streamInvoicePdf(res, invoice = {}) {
  const doc = new PDFDocument({ size: 'A4', margin: 0 });
  const safeNumber = String(invoice.invoiceNumber || 'invoice').replace(/[^a-z0-9-_]/gi, '_');
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${safeNumber}.pdf"`);
  doc.pipe(res);

  const pageWidth = doc.page.width;
  const pageHeight = doc.page.height;
  const marginX = 48;
  const contentWidth = pageWidth - (marginX * 2);
  const colors = {
    navy: '#0B2E59',
    royal: '#1155CC',
    cyan: '#18B7E7',
    sky: '#EAF7FF',
    text: '#14213D',
    muted: '#64748B',
    border: '#D6E4F0',
    soft: '#F8FBFF',
    line: '#B8D7F0',
    successBg: '#E8FFF3',
    successText: '#16794F',
    white: '#FFFFFF',
  };

  const fmt = (v) => v || '-';
  const statusText = String(invoice.status || 'LUNAS').toUpperCase();
  const logoPath = path.join(__dirname, 'assets', 'logo-swimbangar.png');

  const drawRounded = (x, y, w, h, r = 16, fill = colors.white, stroke = colors.border) => {
    doc.save();
    doc.roundedRect(x, y, w, h, r).fillAndStroke(fill, stroke);
    doc.restore();
  };

  const labelValue = (label, value, x, y, width, valueSize = 11) => {
    doc.fillColor(colors.muted).font('Helvetica').fontSize(8.5).text(label.toUpperCase(), x, y, { width });
    doc.fillColor(colors.text).font('Helvetica-Bold').fontSize(valueSize).text(fmt(value), x, y + 13, { width });
  };

  doc.rect(0, 0, pageWidth, pageHeight).fill(colors.white);

  // Decorative top band and watermark
  doc.save();
  doc.rect(0, 0, pageWidth, 136).fill(colors.navy);
  doc.rect(0, 136, pageWidth, 5).fill(colors.cyan);
  doc.restore();

  if (fs.existsSync(logoPath)) {
    try {
      doc.save();
      doc.opacity(0.06).image(logoPath, 130, 210, { fit: [335, 335], align: 'center', valign: 'center' });
      doc.restore();
      doc.image(logoPath, marginX, 28, { fit: [72, 72] });
    } catch {}
  }

  doc.fillColor(colors.white).font('Helvetica-Bold').fontSize(24).text(invoice.companyName || 'SWIM BANGAR', 132, 34, { width: 250 });
  doc.font('Helvetica').fontSize(10.5).text(invoice.companyTagline || 'Program Kursus Renang Siswa & Dewasa', 132, 64, { width: 260 });
  doc.fillColor('#D9ECFF').fontSize(9).text(invoice.companyAddress || 'Bandung, Indonesia', 132, 83, { width: 220 });

  doc.fillColor(colors.white).font('Helvetica-Bold').fontSize(30).text('INVOICE', 360, 34, { width: 190, align: 'right' });
  doc.font('Helvetica').fontSize(10).text(`No. Invoice  ${fmt(invoice.invoiceNumber)}`, 340, 74, { width: 210, align: 'right' });
  doc.text(`Tanggal      ${fmt(invoice.date)}`, 340, 90, { width: 210, align: 'right' });

  // Contact ribbon
  drawRounded(marginX, 158, contentWidth, 34, 10, '#F1F9FF', '#D7EBFA');
  doc.fillColor(colors.muted).font('Helvetica').fontSize(9.5)
    .text(`Telp: ${fmt(invoice.companyPhone)}`, 64, 170, { width: 150 })
    .text(`Email: ${fmt(invoice.companyEmail)}`, 220, 170, { width: 180 })
    .text('Dokumen pembayaran resmi', 410, 170, { width: 120, align: 'right' });

  // Main info cards
  drawRounded(48, 212, 246, 132, 16, colors.white, colors.border);
  drawRounded(302, 212, 246, 132, 16, colors.white, colors.border);

  doc.fillColor(colors.navy).font('Helvetica-Bold').fontSize(12).text('Ditagihkan Kepada', 66, 230);
  labelValue('Nama Murid', invoice.studentName, 66, 256, 190, 11.5);
  labelValue('Program', invoice.program, 66, 292, 190, 11);

  doc.fillColor(colors.navy).font('Helvetica-Bold').fontSize(12).text('Informasi Pembayaran', 320, 230);
  labelValue('Periode', invoice.month, 320, 256, 100, 10.5);
  labelValue('Metode', invoice.method, 320, 292, 100, 10.5);
  labelValue('Status', invoice.status, 438, 256, 86, 10.5);
  labelValue('Nominal', invoice.amountText, 438, 292, 86, 10.5);

  doc.save();
  doc.roundedRect(434, 320, 92, 24, 12).fill(colors.successBg);
  doc.restore();
  doc.fillColor(colors.successText).font('Helvetica-Bold').fontSize(9.5).text(statusText, 434, 328, { width: 92, align: 'center' });

  // Table header
  const tableTop = 372;
  const colX = { no: 68, desc: 110, qty: 386, price: 425, total: 482 };
  const colW = { no: 24, desc: 258, qty: 30, price: 50, total: 48 };
  drawRounded(48, tableTop, 500, 36, 12, colors.navy, colors.navy);
  doc.fillColor(colors.white).font('Helvetica-Bold').fontSize(10)
    .text('No', colX.no, tableTop + 12, { width: colW.no, align: 'center' })
    .text('Deskripsi', colX.desc, tableTop + 12, { width: colW.desc })
    .text('Qty', colX.qty, tableTop + 12, { width: colW.qty, align: 'center' })
    .text('Harga', colX.price, tableTop + 12, { width: colW.price, align: 'right' })
    .text('Total', colX.total, tableTop + 12, { width: colW.total, align: 'right' });

  const invoiceItems = Array.isArray(invoice.items) && invoice.items.length ? invoice.items.slice(0, 10) : [{ description: invoice.description, amount: invoice.amount }];
  const rowHeights = invoiceItems.map((item) => {
    const desc = fmt(item.description);
    const descHeight = Math.max(18, doc.heightOfString(desc, { width: colW.desc, align: 'left' }));
    return Math.max(32, Math.ceil(descHeight) + 12);
  });
  const tableBodyHeight = Math.max(88, rowHeights.reduce((sum, h) => sum + h, 0) + 20);
  drawRounded(48, tableTop + 42, 500, tableBodyHeight, 12, colors.white, colors.border);

  let rowY = tableTop + 56;
  invoiceItems.forEach((item, index) => {
    const rowHeight = rowHeights[index];
    if (index > 0) {
      doc.save();
      doc.moveTo(66, rowY - 8).lineTo(530, rowY - 8).lineWidth(1).strokeColor('#E7EEF7').stroke();
      doc.restore();
    }
    doc.fillColor(colors.text).font('Helvetica').fontSize(10.5)
      .text(String(index + 1), colX.no, rowY + 2, { width: colW.no, align: 'center' })
      .text('1', colX.qty, rowY + 2, { width: colW.qty, align: 'center' })
      .text(formatCurrencyRupiah(item.amount || 0), colX.price, rowY + 2, { width: colW.price, align: 'right' })
      .text(formatCurrencyRupiah(item.amount || 0), colX.total, rowY + 2, { width: colW.total, align: 'right' });
    doc.font('Helvetica-Bold').fontSize(10.6).fillColor(colors.text)
      .text(fmt(item.description), colX.desc, rowY, { width: colW.desc, lineGap: 1.5 });
    rowY += rowHeight;
  });

  // Summary + payment info
  const summaryTop = tableTop + 42 + tableBodyHeight + 18;
  drawRounded(48, summaryTop, 270, 118, 16, colors.soft, '#DCEFFD');
  doc.fillColor(colors.navy).font('Helvetica-Bold').fontSize(12).text('Informasi Transfer', 66, summaryTop + 20);
  labelValue('Bank', invoice.bankName, 66, summaryTop + 47, 72, 11);
  labelValue('Nomor Rekening', invoice.bankAccountNumber, 150, summaryTop + 47, 110, 11);
  labelValue('Atas Nama', invoice.bankAccountName, 66, summaryTop + 84, 180, 11);

  drawRounded(336, summaryTop, 212, 118, 16, colors.white, colors.border);
  doc.fillColor(colors.muted).font('Helvetica').fontSize(10)
    .text('Subtotal', 356, summaryTop + 22)
    .text('Biaya Admin', 356, summaryTop + 47)
    .text('Diskon', 356, summaryTop + 72);
  doc.fillColor(colors.text)
    .text(fmt(invoice.amountText), 435, summaryTop + 22, { width: 90, align: 'right' })
    .text('Rp 0', 435, summaryTop + 47, { width: 90, align: 'right' })
    .text('Rp 0', 435, summaryTop + 72, { width: 90, align: 'right' });
  doc.moveTo(356, summaryTop + 93).lineTo(525, summaryTop + 93).lineWidth(1).strokeColor(colors.line).stroke();
  doc.fillColor(colors.royal).font('Helvetica-Bold').fontSize(14).text('TOTAL', 356, summaryTop + 103);
  doc.fontSize(17).text(fmt(invoice.amountText), 420, summaryTop + 100, { width: 105, align: 'right' });

  const noteTop = summaryTop + 140;
  drawRounded(48, noteTop, 500, 88, 16, '#FBFDFF', colors.border);
  doc.fillColor(colors.navy).font('Helvetica-Bold').fontSize(11).text('Catatan', 66, noteTop + 20);
  doc.fillColor(colors.muted).font('Helvetica').fontSize(9.8).text(
    invoice.note || 'Invoice ini diterbitkan otomatis oleh sistem pembayaran Swim Bangar.',
    66,
    noteTop + 40,
    { width: 464, lineGap: 2 }
  );

  doc.fillColor(colors.muted).font('Helvetica').fontSize(8.8).text(
    'Dokumen ini merupakan bukti pembayaran resmi Swim Bangar. Mohon simpan invoice ini untuk arsip administrasi.',
    48,
    Math.min(pageHeight - 46, noteTop + 128),
    { width: 500, align: 'center' }
  );

  doc.end();
}

function nestedRecordRoutes(type, validator, options = {}) {
  const collectionKey = collectionKeyByType(type);

  app.put(`/api/students/:id/${type}/:recordId`, auth, wrap(async (req, res) => {
    const db = req.db;
    const student = findStudentOr404(req, res);
    if (!student) return;
    if (options.adminOnly && req.session.role !== 'admin') return res.status(403).json({ error: 'Hanya admin yang dapat mengubah data ini' });
    if (!options.adminOnly && !requireStudentManager(req, res, student)) return;
    const record = findNestedRecord(student, type, req.params.recordId);
    if (!record) return res.status(404).json({ error: 'Record not found' });
    const validated = validator(req.body || {});
    if (validated.error) return validationError(res, validated.error);
    const previous = { ...record };
    Object.assign(record, validated.value);
    if (type === 'attendance') {
      const activeCycle = ensureStudentPackageState(student);
      record.packageCycleId = validated.value.status === 'Hadir' ? (previous.packageCycleId || activeCycle?.id || '') : '';
    }
    if (type === 'development' && req.session.role === 'coach') {
      const coach = req.db.accounts.coaches.find((c) => c.id === req.session.userId);
      record.coachId = previous.coachId || coach?.id || '';
      record.coachName = previous.coachName || coach?.name || student.coach || '';
      record.createdAt = previous.createdAt || new Date().toISOString();
    }
    if (options.preserveDate && previous.date) record.date = previous.date;
    if (options.preserveCreatedAt && previous.createdAt) record.createdAt = previous.createdAt;
    if (type === 'attendance') syncStudentPackageProgress(student);
    if (options.notify) options.notify(student, record);
    await writeDb(db);
    await logAction(req, 'update', type, record.id, { studentId: student.id, managedBy: req.session.role });
    res.json(record);
  }));

  app.delete(`/api/students/:id/${type}/:recordId`, auth, wrap(async (req, res) => {
    const db = req.db;
    const student = findStudentOr404(req, res);
    if (!student) return;
    if (options.adminOnly && req.session.role !== 'admin') return res.status(403).json({ error: 'Hanya admin yang dapat menghapus data ini' });
    if (!options.adminOnly && !requireStudentManager(req, res, student)) return;
    const record = findNestedRecord(student, type, req.params.recordId);
    if (!record) return res.status(404).json({ error: 'Record not found' });
    student[collectionKey] = (student[collectionKey] || []).filter((item) => String(item.id) !== String(req.params.recordId));
    if (type === 'attendance') syncStudentPackageProgress(student);
    await writeDb(db);
    await logAction(req, 'delete', type, record.id, { studentId: student.id, managedBy: req.session.role });
    res.json({ ok: true });
  }));
}

nestedRecordRoutes('attendance', validateAttendance, {
  adminOnly: true,
  notify: (student, record) => addNotification(student, 'Absensi', `Status absensi ${record.status} untuk ${record.date} telah diperbarui.`),
});
nestedRecordRoutes('schedule', validateSchedule, {
  adminOnly: true,
  notify: (student, record) => addNotification(student, 'Jadwal', `Jadwal ${record.day} ${record.time} telah diperbarui.`),
});
nestedRecordRoutes('program', validateProgram, {
  notify: (student, record) => addNotification(student, 'Program', `Program ${record.name} telah diperbarui.`),
});
nestedRecordRoutes('development', validateDevelopment, {
  notify: (student, record) => addNotification(student, 'Perkembangan', `${record.title}: ${record.note}`),
});
nestedRecordRoutes('payment', validatePayment, {
  preserveCreatedAt: true,
  notify: (student, record) => addNotification(student, 'Pembayaran', `Pembayaran ${record.month} diperbarui dengan status ${record.status}.`),
});

app.post('/api/finance/coach-earnings', auth, wrap(async (req, res) => {
  if (!requireFinanceAccess(req, res)) return;
  const validated = validateCoachEarning(req.body || {});
  if (validated.error) return validationError(res, validated.error);
  const db = req.db;
  const finance = ensureFinanceShape(db);
  const coach = findCoachByIdentity(db, validated.value);
  const item = {
    id: nextId('CE'),
    coachId: coach?.id || validated.value.coachId || '',
    coachName: coach?.name || validated.value.coachName || '-',
    coachUsername: coach?.username || validated.value.coachUsername || '',
    month: validated.value.month,
    amount: validated.value.amount,
    notes: validated.value.notes,
    status: 'Belum Dibayar',
    createdAt: new Date().toISOString(),
    paidAt: null,
  };
  finance.coachEarnings.unshift(item);
  await writeDb(db);
  await logAction(req, 'create', 'coach_earning', item.id, item);
  res.json(item);
}));

app.post('/api/finance/coach-earnings/:id/pay', auth, wrap(async (req, res) => {
  if (!requireFinanceAccess(req, res)) return;
  const db = req.db;
  const finance = ensureFinanceShape(db);
  const item = finance.coachEarnings.find((entry) => entry.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Data pendapatan coach tidak ditemukan' });
  if (item.status !== 'Dibayar') {
    const expense = buildCoachPaymentExpense(item);
    finance.transactions.unshift(expense);
    item.linkedTransactionId = expense.id;
  } else if (!item.linkedTransactionId) {
    const existingExpense = finance.transactions.find((entry) => entry.source === 'coach_payment' && entry.sourceCoachEarningId === item.id);
    if (existingExpense) item.linkedTransactionId = existingExpense.id;
  }
  item.status = 'Dibayar';
  item.paidAt = new Date().toISOString();
  item.paymentNote = cleanText(req.body?.paymentNote || 'Pembayaran coach sudah dilakukan');
  await writeDb(db);
  await logAction(req, 'update', 'coach_earning', item.id, { status: item.status, paidAt: item.paidAt, linkedTransactionId: item.linkedTransactionId || null });
  res.json(item);
}));

app.post('/api/finance/coach-earnings/:id/reset', auth, wrap(async (req, res) => {
  if (!requireFinanceAccess(req, res)) return;
  const db = req.db;
  const finance = ensureFinanceShape(db);
  const item = finance.coachEarnings.find((entry) => entry.id === req.params.id);
  if (!item) return res.status(404).json({ error: 'Data pendapatan coach tidak ditemukan' });
  const removedTransaction = removeLinkedCoachPaymentTransaction(finance, item.id);
  item.status = 'Belum Dibayar';
  item.paidAt = null;
  item.paymentNote = '';
  item.linkedTransactionId = null;
  await writeDb(db);
  await logAction(req, 'reset', 'coach_earning', item.id, { status: item.status, removedTransactionId: removedTransaction?.id || null });
  res.json(item);
}));

app.delete('/api/finance/coach-earnings/:id', auth, wrap(async (req, res) => {
  if (!requireFinanceAccess(req, res)) return;
  const db = req.db;
  const finance = ensureFinanceShape(db);
  const exists = finance.coachEarnings.find((entry) => entry.id === req.params.id);
  if (!exists) return res.status(404).json({ error: 'Data pendapatan coach tidak ditemukan' });
  const removedTransaction = removeLinkedCoachPaymentTransaction(finance, req.params.id);
  finance.coachEarnings = finance.coachEarnings.filter((entry) => entry.id !== req.params.id);
  db.finance = finance;
  await writeDb(db);
  await logAction(req, 'delete', 'coach_earning', req.params.id, { removedTransactionId: removedTransaction?.id || null });
  res.json({ ok: true });
}));

app.post('/api/finance/transactions', auth, wrap(async (req, res) => {
  if (!requireFinanceAccess(req, res)) return;
  const validated = validateFinanceTransaction(req.body || {});
  if (validated.error) return validationError(res, validated.error);
  const db = req.db;
  const finance = ensureFinanceShape(db);
  const item = {
    id: nextId('TRX'),
    ...validated.value,
    createdAt: new Date().toISOString(),
  };
  finance.transactions.unshift(item);
  await writeDb(db);
  await logAction(req, 'create', 'finance_transaction', item.id, item);
  res.json(item);
}));

app.delete('/api/finance/transactions/:id', auth, wrap(async (req, res) => {
  if (!requireFinanceAccess(req, res)) return;
  const db = req.db;
  const finance = ensureFinanceShape(db);
  const exists = finance.transactions.find((entry) => entry.id === req.params.id);
  if (!exists) return res.status(404).json({ error: 'Transaksi tidak ditemukan' });
  if (exists.locked && exists.source === 'coach_payment') {
    return res.status(400).json({ error: 'Transaksi pembayaran coach otomatis. Gunakan tombol reset pada pendapatan coach untuk membatalkannya.' });
  }
  finance.transactions = finance.transactions.filter((entry) => entry.id !== req.params.id);
  db.finance = finance;
  await writeDb(db);
  await logAction(req, 'delete', 'finance_transaction', req.params.id, {});
  res.json({ ok: true });
}));

app.get('/api/finance/export', auth, wrap(async (req, res) => {
  if (!requireFinanceAccess(req, res)) return;
  const rangeInfo = resolveFinanceReportRange(req.query || {});
  if (rangeInfo.error) return validationError(res, rangeInfo.error);
  const reportData = buildFinanceReportData(req.db, rangeInfo, { category: cleanText(req.query.category), paymentMethod: cleanText(req.query.paymentMethod) });
  const format = cleanLower(req.query.format || 'xlsx') === 'csv' ? 'csv' : 'xlsx';
  const stamp = new Date().toISOString().slice(0, 10);
  const suffix = rangeInfo.preset === 'custom' ? 'custom' : rangeInfo.preset || 'all';
  if (format === 'csv') {
    const csv = financeReportCsv(reportData);
    const filename = `laporan-keuangan-swimbangar-${suffix}-${stamp}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename=${filename}`);
    res.send('\ufeff' + csv);
    return;
  }

  const workbook = await createFinanceWorkbook(reportData);
  const filename = `laporan-keuangan-swimbangar-${suffix}-${stamp}.xlsx`;
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', `attachment; filename=${filename}`);
  await workbook.xlsx.write(res);
  res.end();
}));

app.get('/api/audit-logs', auth, wrap(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const limit = Math.min(Number(req.query.limit || 50), 200);
  const filters = cleanAuditFilters(req.query);
  const items = await readAuditLogs(limit, filters);
  res.json({ items, filters, meta: { total: items.length, limit } });
}));

app.get('/api/admin/system/status', auth, wrap(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const db = req.db;
  const status = getSystemStatus({
    storage: DB_PROVIDER,
    security: 'pbkdf2-session-lockout',
    auditEnabled: true,
    databaseMeta: db.meta || {},
    counts: {
      students: db.students.length,
      coaches: db.accounts?.coaches?.length || 0,
      sessions: db.sessions.length,
    },
  });
  res.json(status);
}));

app.get('/api/admin/system/logs', auth, wrap(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const type = cleanLower(req.query.type || 'app');
  const limit = Math.min(Number(req.query.limit || 100), 500);
  const fileType = type === 'request' ? 'request' : (type === 'error' ? 'error' : 'app');
  const filePath = fileType === 'request'
    ? require('./lib/monitoring').paths.REQUEST_LOG_PATH
    : fileType === 'error'
      ? require('./lib/monitoring').paths.ERROR_LOG_PATH
      : require('./lib/monitoring').paths.APP_LOG_PATH;
  const items = readJsonLines(filePath, limit);
  res.json({ items, meta: { type: fileType, limit, total: items.length } });
}));

app.get('/api/reports/export', auth, wrap(async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const db = req.db;
  const type = cleanText(req.query.type, 'students');
  let csv = '';
  let filename = 'laporan.csv';

  if (type === 'students') {
    csv = toCsv([
      ['ID', 'Nama', 'Username', 'Coach', 'Level', 'Status', 'Kolam', 'Biaya Bulanan', 'Tunggakan'],
      ...db.students.map((s) => [s.id, s.name, s.username, s.coach, s.level, s.status, s.pool, s.monthlyFee, paymentOutstandingStatus(s)]),
    ]);
    filename = 'laporan-murid.csv';
  } else if (type === 'payments') {
    csv = toCsv([
      ['Murid', 'Bulan', 'Jumlah', 'Status', 'Metode', 'Tanggal Input'],
      ...db.students.flatMap((s) => (s.payments || []).map((p) => [s.name, p.month, p.amount, p.status, p.method, p.createdAt || '']))
    ]);
    filename = 'laporan-pembayaran.csv';
  } else if (type === 'monthly') {
    const monthlyMap = {};
    db.students.forEach((student) => {
      (student.payments || []).forEach((payment) => {
        monthlyMap[payment.month] ||= { month: payment.month, lunas: 0, cicil: 0, menunggu: 0, total: 0 };
        const row = monthlyMap[payment.month];
        if (payment.status === 'Lunas') row.lunas += 1;
        if (payment.status === 'Cicil') row.cicil += 1;
        if (payment.status === 'Menunggu') row.menunggu += 1;
        row.total += Number(payment.amount || 0);
      });
    });
    csv = toCsv([
      ['Bulan', 'Lunas', 'Cicil', 'Menunggu', 'Total'],
      ...Object.values(monthlyMap).map((row) => [row.month, row.lunas, row.cicil, row.menunggu, row.total])
    ]);
    filename = 'rekap-bulanan.csv';
  } else if (type === 'audit') {
    const filters = cleanAuditFilters(req.query);
    const items = await readAuditLogs(Math.min(Number(req.query.limit || 200), 200), filters);
    csv = auditLogCsv(items);
    filename = 'audit-log.csv';
  } else {
    return res.status(400).json({ error: 'Jenis laporan tidak valid' });
  }

  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename=${filename}`);
  res.send('\ufeff' + csv);
}));

app.use((err, req, res, next) => {
  recordError(err, req);
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).json({ error: err.message || 'Terjadi kesalahan server' });
});

async function startServer(port = PORT) {
  await bootstrapDb();
  recordAppEvent('info', 'server_starting', { storage: DB_PROVIDER, port });
  return new Promise((resolve, reject) => {
    const server = app.listen(port, () => {
      const address = server.address();
      const actualPort = typeof address === 'object' && address ? address.port : port;
      const message = `Swim Bangar app running on http://localhost:${actualPort} using ${DB_PROVIDER}`;
      console.log(message);
      recordAppEvent('info', 'server_started', { storage: DB_PROVIDER, port: actualPort });
      resolve(server);
    });
    server.on('error', reject);
  });
}

module.exports = { app, startServer };

if (require.main === module) {
  startServer().catch((error) => {
    console.error('Gagal menjalankan server:', error);
    process.exit(1);
  });
}
