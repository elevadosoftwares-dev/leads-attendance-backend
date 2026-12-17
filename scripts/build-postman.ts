/* eslint-disable no-console */
/**
 * Builds the Postman documentation collection, docs/postman/LEADS-Attendance.postman_collection.json.
 *
 *   npm run docs:postman
 *
 * Every request is actually executed against a throw-away copy of the test database (leads_attendance_test,
 * recreated here), and the real responses are saved as Postman examples. Descriptions, field tables and the
 * list of possible responses come from openapi.yaml. The build fails if any operation in the spec is missing.
 * Tokens in the saved examples are replaced with placeholders.
 */
// Must load first: points the app at the test database before env.ts is evaluated.
import '../tests/setup-env';
import fs from 'node:fs';
import path from 'node:path';
import request from 'supertest';
import YAML from 'yaml';
import { closePool } from '../src/db/pool';
import { recreateTestDatabase, runMigrations } from '../src/db/migrator';
import { runAutoClockOut } from '../src/jobs/autoClockOut.job';
import { addDaysToWorkDate, combineWorkDateAndTime, todayWorkDate } from '../src/utils/time';
import {
  OFFICE,
  PASSWORD,
  app,
  createAttendance,
  createOffice,
  createTask,
  createUser,
} from '../tests/helpers';

type Method = 'get' | 'post' | 'put' | 'patch' | 'delete';
type Who = 'public' | 'employee' | 'admin' | 'superAdmin' | 'anyone';

interface Call {
  op: string;
  folder: string;
  name: string;
  method: Method;
  /** Path as shown in Postman, e.g. /tasks/:id. */
  path: string;
  params?: Record<string, string | number>;
  query?: Record<string, string | number>;
  auth: Who;
  body?: unknown;
  /** Shown instead of `body` in the Postman request (e.g. to use {{password}} variables). */
  shownBody?: string;
  file?: string;
  /** Saved as an extra example on the request named here instead of becoming its own request. */
  exampleFor?: string;
  /** Postman test script, used on login requests to store tokens. */
  test?: string;
  expect: number;
}

interface Captured extends Call {
  status: number;
  responseBody: string;
  contentType: string;
}

const FOLDERS: Array<[string, string]> = [
  ['Health', 'Liveness and database connectivity.'],
  ['Auth', 'Sign up, sign in, token refresh and password reset. These requests need no token.'],
  ['Me', 'The signed-in user: profile, push token, password, and the employee home screen.'],
  ['Attendance (employee)', 'Clock in and out from inside the office geofence, and attendance history.'],
  ['Leave (employee)', 'Request leave, see its status, and withdraw a request.'],
  ['Tasks (employee)', "The employee's own tasks, status changes and attachments."],
  ['Announcements', 'Company announcements, visible to every signed-in user.'],
  ['Admin: dashboard', 'Live dashboard data. ADMIN or SUPER_ADMIN.'],
  ['Admin: tasks', 'Create, list, update and delete tasks for employees. ADMIN or SUPER_ADMIN.'],
  ['Admin: announcements', 'Publish and manage announcements. ADMIN or SUPER_ADMIN.'],
  ['Admin: attendance, reports and leaves', 'Corrections, daily reports and leave. ADMIN or SUPER_ADMIN.'],
  [
    'Admin: leave types and holidays',
    'Leave types with yearly allowances (super admin changes them) and holidays for every office or one office.',
  ],
  [
    'Admin: users',
    'Accounts. Admins manage EMPLOYEE accounts; only the SUPER_ADMIN manages admins and sets shift times.',
  ],
  [
    'Offices and company',
    'Offices (location, geofence radius, default shift, late grace minutes) and the company timezone. ' +
      'Admins read the offices they manage; only the SUPER_ADMIN adds, changes, retires or restores them.',
  ],
  ['Admin: teams', 'Named groups of employees, so a task can be given to all of them at once.'],
  [
    'Super admin: office settings (older apps)',
    "The caller's home office. Kept for older apps; use the Offices requests instead.",
  ],
  ['Sign out', 'End the session.'],
];

const TOKEN_VAR: Record<Exclude<Who, 'public' | 'anyone'>, string> = {
  employee: '{{employeeToken}}',
  admin: '{{adminToken}}',
  superAdmin: '{{superAdminToken}}',
};
const WHO_TEXT: Record<Who, string> = {
  public: 'Public (no token)',
  anyone: 'Any signed-in user',
  employee: 'EMPLOYEE',
  admin: 'ADMIN or SUPER_ADMIN',
  superAdmin: 'SUPER_ADMIN only',
};

const STATUS_TEXT: Record<number, string> = {
  200: 'OK',
  201: 'Created',
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  409: 'Conflict',
  422: 'Unprocessable Entity',
  429: 'Too Many Requests',
  503: 'Service Unavailable',
};

// ---------------------------------------------------------------------------------------------- OpenAPI

type Schema = Record<string, unknown>;
const spec = YAML.parse(fs.readFileSync(path.resolve('openapi.yaml'), 'utf8')) as {
  info: { title: string; description: string };
  paths: Record<string, Record<string, Schema>>;
  components: Record<string, Record<string, Schema>>;
};

function deref<T = Schema>(node: unknown): T {
  let n = node as Schema;
  while (n && typeof n.$ref === 'string') {
    const [, , section, name] = (n.$ref as string).split('/');
    n = spec.components[section!]![name!]!;
  }
  return n as T;
}

const operations = new Map<string, { method: string; route: string; op: Schema }>();
for (const [route, ops] of Object.entries(spec.paths)) {
  for (const [method, op] of Object.entries(ops))
    operations.set(op.operationId as string, { method, route, op });
}

/** Flattens allOf / $ref into one object schema. */
function objectSchema(schema: unknown): { properties: Record<string, Schema>; required: string[] } {
  const s = deref(schema);
  const out = { properties: {} as Record<string, Schema>, required: [] as string[] };
  for (const part of (s.allOf as unknown[]) ?? []) {
    const p = objectSchema(part);
    Object.assign(out.properties, p.properties);
    out.required.push(...p.required);
  }
  Object.assign(out.properties, (s.properties as Record<string, Schema>) ?? {});
  out.required.push(...((s.required as string[]) ?? []));
  return out;
}

function typeOf(schema: unknown): string {
  const s = deref(schema);
  if (s.allOf) return typeOf((s.allOf as unknown[])[0]);
  if (s.enum) return (s.enum as unknown[]).join(' \\| ');
  if (s.const !== undefined) return String(s.const);
  const t = Array.isArray(s.type) ? (s.type as string[]).join(' \\| ') : ((s.type as string) ?? 'object');
  if (t === 'array') return `${typeOf(s.items)}[]`;
  return s.format ? `${t} (${s.format as string})` : t;
}

function notesOf(schema: unknown): string {
  const s = deref(schema);
  const raw = schema as Schema;
  const parts: string[] = [];
  const add = (label: string, v: unknown) => v !== undefined && parts.push(`${label} ${String(v)}`);
  add('min', s.minimum);
  add('max', s.maximum);
  add('min length', s.minLength);
  add('max length', s.maxLength);
  if (s.pattern) parts.push(`pattern \`${s.pattern as string}\``);
  add('default', raw.default ?? s.default);
  const desc = (raw.description ?? s.description) as string | undefined;
  if (desc) parts.push(desc.replace(/\s+/g, ' ').trim());
  return parts.join('; ').replace(/\|/g, '\\|');
}

function fieldTable(title: string, rows: Array<[string, string, boolean, string]>): string {
  if (rows.length === 0) return '';
  return [
    `**${title}**`,
    '',
    '| Field | Type | Required | Notes |',
    '|---|---|---|---|',
    ...rows.map(([n, t, r, x]) => `| \`${n}\` | ${t} | ${r ? 'yes' : 'no'} | ${x} |`),
    '',
  ].join('\n');
}

function describe(call: Call): string {
  const entry = operations.get(call.op)!;
  const op = entry.op;
  const lines: string[] = [];
  lines.push(`**${op.summary as string}**`, '');
  lines.push(
    `\`${entry.method.toUpperCase()} /api/v1${entry.route}\` · **Who can call:** ${WHO_TEXT[call.auth]}`,
    '',
  );
  if (op.description) lines.push((op.description as string).trim(), '');

  const params = ((op.parameters as unknown[]) ?? []).map((p) => deref(p));
  const pathParams = params.filter((p) => p.in === 'path');
  const queryParams = params.filter((p) => p.in === 'query');
  lines.push(
    fieldTable(
      'Path parameters',
      pathParams.map((p) => [
        p.name as string,
        typeOf(p.schema),
        true,
        notesOf({ ...(p.schema as Schema), description: p.description }),
      ]),
    ),
  );
  lines.push(
    fieldTable(
      'Query parameters',
      queryParams.map((p) => [
        p.name as string,
        typeOf(p.schema),
        Boolean(p.required),
        notesOf({ ...(p.schema as Schema), description: p.description }),
      ]),
    ),
  );

  const content = (op.requestBody as Schema | undefined)?.content as
    Record<string, { schema: unknown }> | undefined;
  if (content) {
    const [contentType, media] = Object.entries(content)[0]!;
    const body = objectSchema(media.schema);
    lines.push(
      fieldTable(
        `Body (${contentType})`,
        Object.entries(body.properties).map(([name, s]) => [
          name,
          typeOf(s),
          body.required.includes(name),
          notesOf(s),
        ]),
      ),
    );
  }

  const responses = Object.entries((op.responses as Record<string, unknown>) ?? {});
  lines.push('**Responses**', '');
  for (const [code, r] of responses) {
    const desc = (deref(r).description as string).replace(/\s+/g, ' ').trim();
    lines.push(`- \`${code}\` ${desc}`);
  }
  lines.push('', 'See the saved examples for real request and response bodies.');
  return lines.filter((l, i, a) => !(l === '' && a[i - 1] === '')).join('\n');
}

// ---------------------------------------------------------------------------------------------- Running

const tokens: Partial<Record<'employee' | 'admin' | 'superAdmin', string>> = {};

function resolvePath(call: Call): string {
  let p = call.path;
  for (const [k, v] of Object.entries(call.params ?? {})) p = p.replace(`:${k}`, String(v));
  const q = new URLSearchParams(
    Object.entries(call.query ?? {}).map(([k, v]): [string, string] => [k, String(v)]),
  ).toString();
  return `/api/v1${p}${q ? `?${q}` : ''}`;
}

const redact = (text: string) =>
  text
    .replace(
      /"accessToken":\s*"[^"]+"/g,
      '"accessToken": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.<payload>.<signature>"',
    )
    .replace(/"refreshToken":\s*"(?!\{\{)[^"]+"/g, '"refreshToken": "<64-byte opaque refresh token>"');

async function run(call: Call): Promise<Captured> {
  let req = request(app)[call.method](resolvePath(call));
  if (call.auth !== 'public') {
    const role = call.auth === 'anyone' ? 'employee' : call.auth;
    req = req.set('Authorization', `Bearer ${tokens[role]}`);
  }
  if (call.file) req = req.attach('file', call.file);
  else if (call.body !== undefined) req = req.send(call.body as object);
  const res = await req;
  if (res.status !== call.expect) {
    throw new Error(`${call.name}: expected ${call.expect}, got ${res.status} ${JSON.stringify(res.body)}`);
  }
  const contentType = String(res.headers['content-type'] ?? '');
  const responseBody = contentType.includes('json')
    ? redact(JSON.stringify(res.body, null, 2))
    : `<binary ${contentType.split(';')[0]}, ${res.headers['content-length'] ?? '?'} bytes>`;
  return { ...call, status: res.status, responseBody, contentType };
}

// ---------------------------------------------------------------------------------------------- Postman

function postmanRequest(call: Call, description?: string) {
  const query = Object.entries(call.query ?? {}).map(([key, value]) => ({ key, value: String(value) }));
  const variable = Object.entries(call.params ?? {}).map(([key, value]) => ({ key, value: String(value) }));
  const raw = `{{baseUrl}}${call.path}${query.length ? `?${query.map((q) => `${q.key}=${q.value}`).join('&')}` : ''}`;
  const req: Record<string, unknown> = {
    method: call.method.toUpperCase(),
    header: [] as Array<{ key: string; value: string }>,
    url: {
      raw,
      host: ['{{baseUrl}}'],
      path: call.path.split('/').filter(Boolean),
      ...(query.length ? { query } : {}),
      ...(variable.length ? { variable } : {}),
    },
    auth:
      call.auth === 'public'
        ? { type: 'noauth' }
        : {
            type: 'bearer',
            bearer: [
              {
                key: 'token',
                value: TOKEN_VAR[call.auth === 'anyone' ? 'employee' : call.auth],
                type: 'string',
              },
            ],
          },
  };
  if (description) req.description = description;
  if (call.file) {
    req.body = { mode: 'formdata', formdata: [{ key: 'file', type: 'file', src: path.basename(call.file) }] };
  } else if (call.body !== undefined || call.shownBody) {
    (req.header as Array<{ key: string; value: string }>).push({
      key: 'Content-Type',
      value: 'application/json',
    });
    req.body = {
      mode: 'raw',
      raw: call.shownBody ?? JSON.stringify(call.body, null, 2),
      options: { raw: { language: 'json' } },
    };
  }
  return req;
}

function example(c: Captured, label: string) {
  const json = c.contentType.includes('json');
  return {
    name: label,
    originalRequest: postmanRequest(c),
    status: STATUS_TEXT[c.status] ?? String(c.status),
    code: c.status,
    _postman_previewlanguage: json ? 'json' : 'text',
    header: [{ key: 'Content-Type', value: c.contentType || 'application/json' }],
    cookie: [],
    body: c.responseBody,
  };
}

// ---------------------------------------------------------------------------------------------- Scenario

async function main() {
  const testDb = process.env.DB_NAME!;
  await recreateTestDatabase(testDb);
  await runMigrations(testDb);

  const today = todayWorkDate();
  const yesterday = addDaysToWorkDate(today, -1);
  const officeId = await createOffice();
  const superAdmin = await createUser(officeId, {
    role: 'SUPER_ADMIN',
    name: 'Super Admin',
    email: 'superadmin@leads-ndt.com',
  });
  const admin = await createUser(officeId, {
    role: 'ADMIN',
    name: 'Grace Ong',
    email: 'grace.ong@leads-ndt.com',
  });
  const mark = await createUser(officeId, { name: 'Mark Tan', email: 'mark.tan@leads-ndt.com' });
  const john = await createUser(officeId, { name: 'John Lim', email: 'john.lim@leads-ndt.com' });
  const sarah = await createUser(officeId, { name: 'Sarah Lee', email: 'sarah.lee@leads-ndt.com' });
  await createAttendance({
    userId: sarah.id,
    workDate: today,
    clockInUtc: new Date(Date.now() - 2 * 3600_000),
    isLate: true,
  });
  // Mark forgot to clock out three days ago: the night job closed it at his shift end.
  const missedDay = addDaysToWorkDate(today, -3);
  const missedShift = await createAttendance({
    userId: mark.id,
    workDate: missedDay,
    clockInUtc: combineWorkDateAndTime(missedDay, '09:00'),
  });
  await runAutoClockOut(combineWorkDateAndTime(addDaysToWorkDate(missedDay, 1), '00:05'));
  const markTask = await createTask({
    assigneeId: mark.id,
    createdBy: admin.id,
    dueDate: today,
    title: 'Ultrasonic inspection, wing spar WO-24117',
    priority: 'HIGH',
  });
  const carryTask = await createTask({
    assigneeId: mark.id,
    createdBy: admin.id,
    dueDate: today,
    dueTime: '16:00',
    title: 'Eddy current check, landing gear NTM-212',
  });

  const fix = { latitude: OFFICE.lat, longitude: OFFICE.lng, accuracy: 8, isMocked: false };
  // The phone the app sends with every clock-in and clock-out (its id is stored only as a hash).
  const device = { id: 'a1b2c3d4e5f60718', name: 'Samsung SM-A515F', platform: 'android' };
  const credentials = (emailVar: string, passwordVar: string) =>
    `{\n  "email": "{{${emailVar}}}",\n  "password": "{{${passwordVar}}}"\n}`;
  const saveToken = (variable: string) =>
    [
      'const data = pm.response.json().data;',
      `if (data && data.accessToken) {`,
      `  pm.collectionVariables.set('${variable}', data.accessToken);`,
      `  pm.collectionVariables.set('refreshToken', data.refreshToken);`,
      '}',
    ].join('\n');

  const captured: Captured[] = [];
  const exec = async (call: Call) => {
    const c = await run(call);
    captured.push(c);
    return JSON.parse(c.contentType.includes('json') ? c.responseBody.replace(/<[^>]+>/g, 'x') : '{}');
  };
  const loginAs = async (who: 'superAdmin' | 'admin' | 'employee', email: string, name: string) => {
    const res = await request(app).post('/api/v1/auth/login').send({ email, password: PASSWORD });
    tokens[who] = res.body.data.accessToken;
    const vars = { superAdmin: 'superAdmin', admin: 'admin', employee: 'employee' }[who];
    captured.push({
      op: 'login',
      folder: 'Auth',
      name,
      method: 'post',
      path: '/auth/login',
      auth: 'public',
      body: { email, password: PASSWORD },
      shownBody: credentials(`${vars}Email`, `${vars}Password`),
      test: saveToken(`${vars}Token`),
      expect: 200,
      status: res.status,
      responseBody: redact(JSON.stringify(res.body, null, 2)),
      contentType: String(res.headers['content-type']),
    });
    return res.body.data.refreshToken as string;
  };

  // Health and auth
  await exec({
    op: 'getHealth',
    folder: 'Health',
    name: 'Health check',
    method: 'get',
    path: '/health',
    auth: 'public',
    expect: 200,
  });
  await loginAs('superAdmin', superAdmin.email, 'Login (super admin)');
  await loginAs('admin', admin.email, 'Login (admin)');
  const markRefresh = await loginAs('employee', mark.email, 'Login (employee)');
  await exec({
    op: 'login',
    folder: 'Auth',
    name: 'Wrong password',
    exampleFor: 'Login (employee)',
    method: 'post',
    path: '/auth/login',
    auth: 'public',
    body: { email: mark.email, password: 'Wrong-pass-1' },
    expect: 401,
  });
  const signup = await exec({
    op: 'signup',
    folder: 'Auth',
    name: 'Sign up (employee)',
    method: 'post',
    path: '/auth/signup',
    auth: 'public',
    body: { name: 'Jane Lim', email: 'jane.lim@leads-ndt.com', password: 'Welcome123' },
    expect: 201,
  });
  await exec({
    op: 'signup',
    folder: 'Auth',
    name: 'Email already registered',
    exampleFor: 'Sign up (employee)',
    method: 'post',
    path: '/auth/signup',
    auth: 'public',
    body: { name: 'Mark Tan', email: mark.email, password: 'Welcome123' },
    expect: 409,
  });
  await exec({
    op: 'signup',
    folder: 'Auth',
    name: 'Validation error',
    exampleFor: 'Sign up (employee)',
    method: 'post',
    path: '/auth/signup',
    auth: 'public',
    body: { name: 'J', email: 'not-an-email', password: 'short' },
    expect: 400,
  });
  await exec({
    op: 'login',
    folder: 'Auth',
    name: 'Account waiting for approval',
    exampleFor: 'Login (employee)',
    method: 'post',
    path: '/auth/login',
    auth: 'public',
    body: { email: 'jane.lim@leads-ndt.com', password: 'Welcome123' },
    expect: 403,
  });
  const refreshed = await exec({
    op: 'refreshTokens',
    folder: 'Auth',
    name: 'Refresh tokens',
    method: 'post',
    path: '/auth/refresh',
    auth: 'public',
    body: { refreshToken: markRefresh },
    shownBody: '{\n  "refreshToken": "{{refreshToken}}"\n}',
    expect: 200,
    test: saveToken('employeeToken'),
  });
  void refreshed;
  await exec({
    op: 'forgotPassword',
    folder: 'Auth',
    name: 'Forgot password',
    method: 'post',
    path: '/auth/forgot-password',
    auth: 'public',
    body: { email: john.email },
    expect: 200,
  });
  await exec({
    op: 'resetPassword',
    folder: 'Auth',
    name: 'Reset password (invalid token)',
    method: 'post',
    path: '/auth/reset-password',
    auth: 'public',
    body: { token: 'token-from-the-reset-link', newPassword: 'NewPassw0rd' },
    expect: 400,
  });

  // Me
  await exec({
    op: 'getMe',
    folder: 'Me',
    name: 'My profile',
    method: 'get',
    path: '/me',
    auth: 'anyone',
    expect: 200,
  });
  await exec({
    op: 'registerDeviceToken',
    folder: 'Me',
    name: 'Register push token',
    method: 'post',
    path: '/me/device-token',
    auth: 'anyone',
    body: { fcmToken: 'cWaobrarS0WCy5DLKo-syw:APA91bExampleToken', platform: 'android' },
    expect: 200,
  });
  await exec({
    op: 'getMe',
    folder: 'Me',
    name: 'Missing or invalid token',
    exampleFor: 'My profile',
    method: 'get',
    path: '/me',
    auth: 'public',
    expect: 401,
  });
  await exec({
    op: 'getToday',
    folder: 'Me',
    name: 'Home screen (today)',
    method: 'get',
    path: '/me/today',
    auth: 'employee',
    expect: 200,
  });

  // Attendance and tasks (employee)
  await exec({
    op: 'clockIn',
    folder: 'Attendance (employee)',
    name: 'Outside the geofence',
    exampleFor: 'Clock in',
    method: 'post',
    path: '/attendance/clock-in',
    auth: 'employee',
    body: { ...fix, latitude: OFFICE.lat + 0.01 },
    expect: 422,
  });
  await exec({
    op: 'clockIn',
    folder: 'Attendance (employee)',
    name: 'Clock in',
    method: 'post',
    path: '/attendance/clock-in',
    auth: 'employee',
    body: { ...fix, device },
    expect: 201,
  });
  await exec({
    op: 'clockIn',
    folder: 'Attendance (employee)',
    name: 'Already clocked in',
    exampleFor: 'Clock in',
    method: 'post',
    path: '/attendance/clock-in',
    auth: 'employee',
    body: fix,
    expect: 409,
  });
  await exec({
    op: 'getCurrentShift',
    folder: 'Attendance (employee)',
    name: 'Current shift',
    method: 'get',
    path: '/attendance/current',
    auth: 'employee',
    expect: 200,
  });
  await exec({
    op: 'listMyTasks',
    folder: 'Tasks (employee)',
    name: 'My tasks for a date',
    method: 'get',
    path: '/tasks',
    query: { date: today },
    auth: 'employee',
    expect: 200,
  });
  await exec({
    op: 'getTask',
    folder: 'Tasks (employee)',
    name: 'Task detail',
    method: 'get',
    path: '/tasks/:id',
    params: { id: markTask },
    auth: 'employee',
    expect: 200,
  });
  await exec({
    op: 'updateTaskStatus',
    folder: 'Tasks (employee)',
    name: 'Start task',
    method: 'patch',
    path: '/tasks/:id/status',
    params: { id: markTask },
    auth: 'employee',
    body: { status: 'IN_PROGRESS' },
    expect: 200,
  });
  await exec({
    op: 'updateTaskStatus',
    folder: 'Tasks (employee)',
    name: 'Not allowed status change',
    exampleFor: 'Start task',
    method: 'patch',
    path: '/tasks/:id/status',
    params: { id: markTask },
    auth: 'employee',
    body: { status: 'TODO' },
    expect: 400,
  });
  const attachment = await exec({
    op: 'uploadTaskAttachment',
    folder: 'Tasks (employee)',
    name: 'Upload attachment',
    method: 'post',
    path: '/tasks/:id/attachments',
    params: { id: markTask },
    auth: 'employee',
    file: path.resolve('docs/postman/sample-report.pdf'),
    expect: 201,
  });
  await exec({
    op: 'downloadFile',
    folder: 'Tasks (employee)',
    name: 'Download attachment',
    method: 'get',
    path: '/files/:id',
    params: { id: attachment.data.id },
    auth: 'employee',
    expect: 200,
  });
  await exec({
    op: 'stepOut',
    folder: 'Attendance (employee)',
    name: 'Step out (permission)',
    method: 'post',
    path: '/attendance/step-out',
    auth: 'employee',
    body: { reason: 'PERMISSION', note: 'Bank visit' },
    expect: 201,
  });
  await exec({
    op: 'stepOut',
    folder: 'Attendance (employee)',
    name: 'Already stepped out',
    exampleFor: 'Step out (permission)',
    method: 'post',
    path: '/attendance/step-out',
    auth: 'employee',
    body: { reason: 'LUNCH', note: null },
    expect: 409,
  });
  await exec({
    op: 'backIn',
    folder: 'Attendance (employee)',
    name: 'Back in',
    method: 'post',
    path: '/attendance/back-in',
    auth: 'employee',
    body: { ...fix, device },
    expect: 200,
  });
  await exec({
    op: 'updateTaskStatus',
    folder: 'Tasks (employee)',
    name: 'Mark task done (waits for approval)',
    method: 'patch',
    path: '/tasks/:id/status',
    params: { id: markTask },
    auth: 'employee',
    body: { status: 'COMPLETED' },
    expect: 200,
  });
  await exec({
    op: 'adminReviewTask',
    folder: 'Admin: tasks',
    name: 'Send task back with a note',
    method: 'post',
    path: '/admin/tasks/:id/review',
    params: { id: markTask },
    auth: 'admin',
    body: { decision: 'SEND_BACK', userId: mark.id, note: 'Please attach the inspection photos.' },
    expect: 200,
  });
  await exec({
    op: 'updateTaskStatus',
    folder: 'Tasks (employee)',
    name: 'Mark task done again',
    method: 'patch',
    path: '/tasks/:id/status',
    params: { id: markTask },
    auth: 'employee',
    body: { status: 'COMPLETED' },
    expect: 200,
  });
  await exec({
    op: 'adminReviewTask',
    folder: 'Admin: tasks',
    name: 'Approve task',
    method: 'post',
    path: '/admin/tasks/:id/review',
    params: { id: markTask },
    auth: 'admin',
    body: { decision: 'APPROVE', userId: mark.id },
    expect: 200,
  });
  await exec({
    op: 'adminReviewTask',
    folder: 'Admin: tasks',
    name: 'Not awaiting approval',
    exampleFor: 'Approve task',
    method: 'post',
    path: '/admin/tasks/:id/review',
    params: { id: markTask },
    auth: 'admin',
    body: { decision: 'APPROVE', userId: mark.id },
    expect: 409,
  });
  await exec({
    op: 'clockOut',
    folder: 'Attendance (employee)',
    name: 'Clock out with daily report',
    method: 'post',
    path: '/attendance/clock-out',
    auth: 'employee',
    body: {
      ...fix,
      summary: 'Completed ultrasonic inspection of the wing spar. Report uploaded.',
      blockers: 'Waiting for the eddy current probe to be recalibrated.',
      notes: null,
      carryOverTaskIds: [carryTask],
      device,
    },
    expect: 200,
  });
  await exec({
    op: 'clockOut',
    folder: 'Attendance (employee)',
    name: 'Not clocked in',
    exampleFor: 'Clock out with daily report',
    method: 'post',
    path: '/attendance/clock-out',
    auth: 'employee',
    body: { ...fix, summary: 'Done' },
    expect: 404,
  });
  await exec({
    op: 'getAttendanceHistory',
    folder: 'Attendance (employee)',
    name: 'Attendance history (month)',
    method: 'get',
    path: '/attendance/history',
    query: { month: today.slice(0, 7) },
    auth: 'employee',
    expect: 200,
  });
  const clockOutRequest = await exec({
    op: 'requestClockOutCorrection',
    folder: 'Attendance (employee)',
    name: 'Ask for the real clock-out time (missed clock-out)',
    method: 'post',
    path: '/attendance/:id/clock-out-request',
    params: { id: missedShift },
    auth: 'employee',
    body: {
      clockOutUtc: combineWorkDateAndTime(missedDay, '19:15').toISOString().replace('.000', ''),
      reason: 'Stayed for the engine run-up and forgot to clock out',
    },
    expect: 201,
  });
  await exec({
    op: 'requestClockOutCorrection',
    folder: 'Attendance (employee)',
    name: 'Already waiting',
    exampleFor: 'Ask for the real clock-out time (missed clock-out)',
    method: 'post',
    path: '/attendance/:id/clock-out-request',
    params: { id: missedShift },
    auth: 'employee',
    body: {
      clockOutUtc: combineWorkDateAndTime(missedDay, '19:15').toISOString().replace('.000', ''),
      reason: 'Asking again',
    },
    expect: 409,
  });
  await exec({
    op: 'adminListClockOutRequests',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Clock-out corrections waiting',
    method: 'get',
    path: '/admin/clock-out-requests',
    query: { status: 'PENDING' },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminReviewClockOutRequest',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Approve a clock-out correction',
    method: 'post',
    path: '/admin/clock-out-requests/:id/review',
    params: { id: clockOutRequest.data.id },
    auth: 'admin',
    body: { decision: 'APPROVE', note: null },
    expect: 200,
  });
  await exec({
    op: 'adminReviewClockOutRequest',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Already answered',
    exampleFor: 'Approve a clock-out correction',
    method: 'post',
    path: '/admin/clock-out-requests/:id/review',
    params: { id: clockOutRequest.data.id },
    auth: 'admin',
    body: { decision: 'REJECT', note: 'Gate log shows 18:05' },
    expect: 409,
  });

  // Admin: tasks
  const created = await exec({
    op: 'adminCreateTask',
    folder: 'Admin: tasks',
    name: 'Create task',
    method: 'post',
    path: '/admin/tasks',
    auth: 'admin',
    body: {
      title: 'Magnetic particle inspection, engine mount',
      description: 'Use the portable yoke. Record indications on form NDT-07.',
      assigneeIds: [john.id],
      priority: 'MEDIUM',
      dueDate: today,
      dueTime: '17:00',
    },
    expect: 201,
  });
  await exec({
    op: 'adminListTasks',
    folder: 'Admin: tasks',
    name: 'List tasks',
    method: 'get',
    path: '/admin/tasks',
    query: { date: today, page: 1, pageSize: 20 },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminTaskStats',
    folder: 'Admin: tasks',
    name: 'Task stats',
    method: 'get',
    path: '/admin/tasks/stats',
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminUpdateTask',
    folder: 'Admin: tasks',
    name: 'Update task',
    method: 'patch',
    path: '/admin/tasks/:id',
    params: { id: created.data.id },
    auth: 'admin',
    body: { priority: 'HIGH', dueTime: '15:30' },
    expect: 200,
  });
  await exec({
    op: 'adminDeleteTask',
    folder: 'Admin: tasks',
    name: 'Delete task',
    method: 'delete',
    path: '/admin/tasks/:id',
    params: { id: created.data.id },
    auth: 'admin',
    expect: 200,
  });

  // Announcements
  const announcement = await exec({
    op: 'adminCreateAnnouncement',
    folder: 'Admin: announcements',
    name: 'Create announcement',
    method: 'post',
    path: '/admin/announcements',
    auth: 'admin',
    body: {
      title: 'Hangar 2 closed on Friday',
      body: 'Hangar 2 is closed on Friday for floor resurfacing. Use Hangar 1 for all inspections.',
      category: 'SAFETY',
      isPinned: true,
      notify: true,
    },
    expect: 201,
  });
  await exec({
    op: 'listAnnouncements',
    folder: 'Announcements',
    name: 'List announcements',
    method: 'get',
    path: '/announcements',
    query: { page: 1, pageSize: 20 },
    auth: 'anyone',
    expect: 200,
  });
  await exec({
    op: 'getAnnouncement',
    folder: 'Announcements',
    name: 'Announcement detail',
    method: 'get',
    path: '/announcements/:id',
    params: { id: announcement.data.id },
    auth: 'anyone',
    expect: 200,
  });
  await exec({
    op: 'adminUpdateAnnouncement',
    folder: 'Admin: announcements',
    name: 'Update announcement',
    method: 'patch',
    path: '/admin/announcements/:id',
    params: { id: announcement.data.id },
    auth: 'admin',
    body: { isPinned: false },
    expect: 200,
  });
  await exec({
    op: 'adminDeleteAnnouncement',
    folder: 'Admin: announcements',
    name: 'Delete announcement',
    method: 'delete',
    path: '/admin/announcements/:id',
    params: { id: announcement.data.id },
    auth: 'admin',
    expect: 200,
  });

  // Admin: dashboard, attendance, reports, leaves
  await exec({
    op: 'adminGetOverview',
    folder: 'Admin: dashboard',
    name: 'Overview',
    method: 'get',
    path: '/admin/overview',
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminGetLiveAttendance',
    folder: 'Admin: dashboard',
    name: 'Live attendance',
    method: 'get',
    path: '/admin/attendance/live',
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminGetOverview',
    folder: 'Admin: dashboard',
    name: 'Employee token',
    exampleFor: 'Overview',
    method: 'get',
    path: '/admin/overview',
    auth: 'employee',
    expect: 403,
  });
  const manualRecord = await exec({
    op: 'adminAddManualAttendance',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Add manual attendance',
    method: 'post',
    path: '/admin/attendance/manual',
    auth: 'admin',
    body: {
      userId: john.id,
      workDate: yesterday,
      clockInUtc: combineWorkDateAndTime(yesterday, '09:04').toISOString().replace('.000', ''),
      clockOutUtc: combineWorkDateAndTime(yesterday, '18:02').toISOString().replace('.000', ''),
      reason: 'Phone battery died before clock-in',
    },
    expect: 201,
  });
  await exec({
    op: 'adminListReports',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Daily reports',
    method: 'get',
    path: '/admin/reports',
    query: { date: today },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminGetAttendance',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Get an attendance record',
    method: 'get',
    path: '/admin/attendance/:id',
    params: { id: manualRecord.data.id },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminCorrectAttendance',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Correct clock-in and clock-out',
    method: 'patch',
    path: '/admin/attendance/:id',
    params: { id: manualRecord.data.id },
    auth: 'admin',
    body: {
      clockInUtc: combineWorkDateAndTime(yesterday, '08:58').toISOString().replace('.000', ''),
      clockOutUtc: combineWorkDateAndTime(yesterday, '18:10').toISOString().replace('.000', ''),
      reason: 'Times confirmed from the gate log',
    },
    expect: 200,
  });
  await exec({
    op: 'adminCorrectAttendance',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Clock-in on another day',
    exampleFor: 'Correct clock-in and clock-out',
    method: 'patch',
    path: '/admin/attendance/:id',
    params: { id: manualRecord.data.id },
    auth: 'admin',
    body: {
      clockInUtc: combineWorkDateAndTime(today, '08:00').toISOString().replace('.000', ''),
      reason: 'Wrong day',
    },
    expect: 400,
  });
  for (const [op, kind, name] of [
    ['adminAttendanceReport', 'attendance', 'Attendance report'],
    ['adminTaskReport', 'tasks', 'Task report'],
    ['adminLeaveReport', 'leaves', 'Leave report'],
    ['adminSuspiciousClockInsReport', 'suspicious-clock-ins', 'Suspicious clock-ins'],
  ] as const) {
    await exec({
      op,
      folder: 'Admin: attendance, reports and leaves',
      name,
      method: 'get',
      path: `/admin/reports/${kind}`,
      query: { from: `${today.slice(0, 7)}-01`, to: today },
      auth: 'admin',
      expect: 200,
    });
  }
  await exec({
    op: 'adminDeleteAttendance',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Delete an attendance record',
    method: 'delete',
    path: '/admin/attendance/:id',
    params: { id: manualRecord.data.id },
    auth: 'admin',
    body: { reason: 'Entered for the wrong person' },
    expect: 200,
  });
  const leaveFrom = addDaysToWorkDate(today, 14);
  const recorded = await exec({
    op: 'adminCreateLeave',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Record leave',
    method: 'post',
    path: '/admin/leaves',
    auth: 'admin',
    body: {
      userId: john.id,
      fromDate: leaveFrom,
      toDate: addDaysToWorkDate(leaveFrom, 3),
      reason: 'Annual leave',
    },
    expect: 201,
  });
  await exec({
    op: 'adminListLeaves',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Leaves on a date',
    method: 'get',
    path: '/admin/leaves',
    query: { date: leaveFrom },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminUpdateLeave',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Change leave dates',
    method: 'patch',
    path: '/admin/leaves/:id',
    params: { id: recorded.data.id },
    auth: 'admin',
    body: { toDate: addDaysToWorkDate(leaveFrom, 4), reason: 'Annual leave (extended)' },
    expect: 200,
  });
  await exec({
    op: 'adminListLeaveTypes',
    folder: 'Admin: leave types and holidays',
    name: 'Leave types',
    method: 'get',
    path: '/admin/leave-types',
    auth: 'admin',
    expect: 200,
  });
  const leaveType = await exec({
    op: 'adminCreateLeaveType',
    folder: 'Admin: leave types and holidays',
    name: 'Add a leave type',
    method: 'post',
    path: '/admin/leave-types',
    auth: 'superAdmin',
    body: { name: 'Bereavement Leave', code: 'BL', annualDays: 3, isPaid: true },
    expect: 201,
  });
  await exec({
    op: 'adminUpdateLeaveType',
    folder: 'Admin: leave types and holidays',
    name: 'Change a leave type’s yearly days',
    method: 'patch',
    path: '/admin/leave-types/:id',
    params: { id: leaveType.data.id },
    auth: 'superAdmin',
    body: { annualDays: 5 },
    expect: 200,
  });
  const holiday = await exec({
    op: 'adminCreateHoliday',
    folder: 'Admin: leave types and holidays',
    name: 'Add a holiday for every office',
    method: 'post',
    path: '/admin/holidays',
    auth: 'superAdmin',
    body: { date: addDaysToWorkDate(today, 40), name: 'Company Foundation Day' },
    expect: 201,
  });
  await exec({
    op: 'adminListHolidays',
    folder: 'Admin: leave types and holidays',
    name: 'Holidays this year',
    method: 'get',
    path: '/admin/holidays',
    query: { year: Number(addDaysToWorkDate(today, 40).slice(0, 4)) },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminUpdateHoliday',
    folder: 'Admin: leave types and holidays',
    name: 'Rename a holiday',
    method: 'patch',
    path: '/admin/holidays/:id',
    params: { id: holiday.data.id },
    auth: 'superAdmin',
    body: { name: 'Founders’ Day' },
    expect: 200,
  });
  await exec({
    op: 'adminLeaveBalance',
    folder: 'Admin: leave types and holidays',
    name: 'An employee’s leave balance',
    method: 'get',
    path: '/admin/users/:id/leave-balance',
    params: { id: john.id },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'myLeaveTypes',
    folder: 'Leave (employee)',
    name: 'Leave types I can choose',
    method: 'get',
    path: '/me/leave-types',
    auth: 'employee',
    expect: 200,
  });
  await exec({
    op: 'myLeaveBalance',
    folder: 'Leave (employee)',
    name: 'My leave balance',
    method: 'get',
    path: '/me/leave-balance',
    auth: 'employee',
    expect: 200,
  });
  await exec({
    op: 'myHolidays',
    folder: 'Leave (employee)',
    name: 'My office’s holidays',
    method: 'get',
    path: '/me/holidays',
    auth: 'employee',
    expect: 200,
  });
  const calendarMonth = addDaysToWorkDate(today, 40).slice(0, 7);
  let saturday = `${calendarMonth}-01`;
  while (new Date(`${saturday}T00:00:00Z`).getUTCDay() !== 6) saturday = addDaysToWorkDate(saturday, 1);
  await exec({
    op: 'adminWorkCalendar',
    folder: 'Admin: leave types and holidays',
    name: 'A month’s Saturdays, Sundays and holidays',
    method: 'get',
    path: '/admin/calendar',
    query: { month: calendarMonth },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminSaveWorkingWeekends',
    folder: 'Admin: leave types and holidays',
    name: 'Make a Saturday a working day',
    method: 'put',
    path: '/admin/calendar/working-weekends',
    auth: 'superAdmin',
    body: { month: calendarMonth, officeId: null, workingDates: [saturday] },
    expect: 200,
  });
  await exec({
    op: 'myWorkingWeekends',
    folder: 'Leave (employee)',
    name: 'Saturdays and Sundays my office works',
    method: 'get',
    path: '/me/working-weekends',
    auth: 'employee',
    expect: 200,
  });
  await exec({
    op: 'adminDeleteHoliday',
    folder: 'Admin: leave types and holidays',
    name: 'Remove a holiday',
    method: 'delete',
    path: '/admin/holidays/:id',
    params: { id: holiday.data.id },
    auth: 'superAdmin',
    expect: 200,
  });
  const requestFrom = addDaysToWorkDate(today, 21);
  const requested = await exec({
    op: 'requestLeave',
    folder: 'Leave (employee)',
    name: 'Request leave',
    method: 'post',
    path: '/me/leaves',
    auth: 'employee',
    body: { fromDate: requestFrom, toDate: addDaysToWorkDate(requestFrom, 1), reason: 'Family function' },
    expect: 201,
  });
  const second = await exec({
    op: 'requestLeave',
    folder: 'Leave (employee)',
    name: 'Request another day',
    method: 'post',
    path: '/me/leaves',
    auth: 'employee',
    body: {
      fromDate: addDaysToWorkDate(requestFrom, 7),
      toDate: addDaysToWorkDate(requestFrom, 7),
      halfDay: 'AM',
      reason: 'Doctor',
    },
    expect: 201,
  });
  const third = await exec({
    op: 'requestLeave',
    folder: 'Leave (employee)',
    name: 'Request a third day',
    method: 'post',
    path: '/me/leaves',
    auth: 'employee',
    body: {
      fromDate: addDaysToWorkDate(requestFrom, 9),
      toDate: addDaysToWorkDate(requestFrom, 9),
      reason: 'Errands',
    },
    expect: 201,
  });
  await exec({
    op: 'updateMyLeave',
    folder: 'Leave (employee)',
    name: 'Change my request',
    method: 'patch',
    path: '/me/leaves/:id',
    params: { id: requested.data.id },
    auth: 'employee',
    body: { reason: 'Family function (sister’s wedding)' },
    expect: 200,
  });
  await exec({
    op: 'listMyLeaves',
    folder: 'Leave (employee)',
    name: 'My leave',
    method: 'get',
    path: '/me/leaves',
    auth: 'employee',
    expect: 200,
  });
  await exec({
    op: 'withdrawLeave',
    folder: 'Leave (employee)',
    name: 'Withdraw a request',
    method: 'post',
    path: '/me/leaves/:id/withdraw',
    params: { id: third.data.id },
    auth: 'employee',
    expect: 200,
  });
  await exec({
    op: 'adminListLeaves',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Pending leave requests',
    method: 'get',
    path: '/admin/leaves',
    query: { status: 'PENDING' },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminApproveLeave',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Approve leave request',
    method: 'post',
    path: '/admin/leaves/:id/approve',
    params: { id: requested.data.id },
    auth: 'admin',
    body: { note: 'Approved' },
    expect: 200,
  });
  await exec({
    op: 'adminRejectLeave',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Reject leave request',
    method: 'post',
    path: '/admin/leaves/:id/reject',
    params: { id: second.data.id },
    auth: 'admin',
    body: { note: 'Audit that week' },
    expect: 200,
  });
  await exec({
    op: 'adminCancelLeave',
    folder: 'Admin: attendance, reports and leaves',
    name: 'Cancel approved leave',
    method: 'post',
    path: '/admin/leaves/:id/cancel',
    params: { id: requested.data.id },
    auth: 'admin',
    body: { note: 'Plans changed' },
    expect: 200,
  });

  // Admin: users
  const janeId = signup.data.id as number;
  await exec({
    op: 'adminListUsers',
    folder: 'Admin: users',
    name: 'Pending sign-ups',
    method: 'get',
    path: '/admin/users',
    query: { status: 'PENDING' },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminApproveUser',
    folder: 'Admin: users',
    name: 'Approve sign-up',
    method: 'post',
    path: '/admin/users/:id/approve',
    params: { id: janeId },
    auth: 'admin',
    body: {},
    expect: 200,
  });
  const reject = await request(app)
    .post('/api/v1/auth/signup')
    .send({ name: 'Unknown Person', email: 'unknown.person@gmail.com', password: 'Welcome123' });
  await exec({
    op: 'adminRejectUser',
    folder: 'Admin: users',
    name: 'Reject sign-up',
    method: 'post',
    path: '/admin/users/:id/reject',
    params: { id: reject.body.data.id },
    auth: 'admin',
    expect: 200,
  });
  const employee = await exec({
    op: 'adminCreateUser',
    folder: 'Admin: users',
    name: 'Create employee',
    method: 'post',
    path: '/admin/users',
    auth: 'admin',
    body: { name: 'David Ng', email: 'david.ng@leads-ndt.com', password: 'Welcome123', role: 'EMPLOYEE' },
    expect: 201,
  });
  await exec({
    op: 'adminCreateUser',
    folder: 'Admin: users',
    name: 'Admin tries to create an admin',
    exampleFor: 'Create employee',
    method: 'post',
    path: '/admin/users',
    auth: 'admin',
    body: { name: 'Kevin Chua', email: 'kevin.chua@leads-ndt.com', password: 'Welcome123', role: 'ADMIN' },
    expect: 403,
  });
  await exec({
    op: 'adminCreateUser',
    folder: 'Admin: users',
    name: 'Create admin (super admin)',
    method: 'post',
    path: '/admin/users',
    auth: 'superAdmin',
    body: {
      name: 'Kevin Chua',
      email: 'kevin.chua@leads-ndt.com',
      password: 'Welcome123',
      role: 'ADMIN',
      shiftStart: '08:30',
      shiftEnd: '17:30',
    },
    expect: 201,
  });
  await exec({
    op: 'adminUpdateUser',
    folder: 'Admin: users',
    name: 'Rename user',
    method: 'patch',
    path: '/admin/users/:id',
    params: { id: employee.data.id },
    auth: 'admin',
    body: { name: 'David Ng Wei' },
    expect: 200,
  });
  await exec({
    op: 'adminUpdateUser',
    folder: 'Admin: users',
    name: 'Admin tries to set a shift time',
    exampleFor: 'Rename user',
    method: 'patch',
    path: '/admin/users/:id',
    params: { id: employee.data.id },
    auth: 'admin',
    body: { shiftStart: '10:00' },
    expect: 403,
  });
  await exec({
    op: 'adminUpdateUser',
    folder: 'Admin: users',
    name: 'Change shift / promote (super admin)',
    method: 'patch',
    path: '/admin/users/:id',
    params: { id: employee.data.id },
    auth: 'superAdmin',
    body: { shiftStart: '10:00', shiftEnd: '19:00', role: 'ADMIN' },
    expect: 200,
  });
  await exec({
    op: 'adminDeactivateUser',
    folder: 'Admin: users',
    name: 'Remove user',
    method: 'delete',
    path: '/admin/users/:id',
    params: { id: sarah.id },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminDeactivateUser',
    folder: 'Admin: users',
    name: 'Admin tries to remove the super admin',
    exampleFor: 'Remove user',
    method: 'delete',
    path: '/admin/users/:id',
    params: { id: superAdmin.id },
    auth: 'admin',
    expect: 403,
  });
  await exec({
    op: 'adminListUsers',
    folder: 'Admin: users',
    name: 'Active users',
    method: 'get',
    path: '/admin/users',
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminListUsers',
    folder: 'Admin: users',
    name: 'Removed users',
    method: 'get',
    path: '/admin/users',
    query: { status: 'INACTIVE' },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminReactivateUser',
    folder: 'Admin: users',
    name: 'Reactivate user',
    method: 'post',
    path: '/admin/users/:id/reactivate',
    params: { id: sarah.id },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminResetUserDevice',
    folder: 'Admin: users',
    name: 'Reset registered phone',
    method: 'delete',
    path: '/admin/users/:id/device',
    params: { id: sarah.id },
    auth: 'admin',
    expect: 200,
  });

  // Offices and company
  await exec({
    op: 'listPublicOffices',
    folder: 'Offices and company',
    name: 'Office names (sign-up)',
    method: 'get',
    path: '/offices',
    auth: 'public',
    expect: 200,
  });
  const branch = await exec({
    op: 'superAdminCreateOffice',
    folder: 'Offices and company',
    name: 'Add office',
    method: 'post',
    path: '/admin/offices',
    auth: 'superAdmin',
    body: {
      name: 'LEADS Seletar Hangar',
      address: '1 Seletar Aerospace Drive, Singapore',
      latitude: 1.4167,
      longitude: 103.8667,
      radiusMeters: 200,
      defaultShiftStart: '08:00',
      defaultShiftEnd: '17:00',
      lateGraceMinutes: 10,
    },
    expect: 201,
  });
  await exec({
    op: 'superAdminCreateOffice',
    folder: 'Offices and company',
    name: 'Admin token (not allowed)',
    exampleFor: 'Add office',
    method: 'post',
    path: '/admin/offices',
    auth: 'admin',
    body: { name: 'X', address: 'X', latitude: 1, longitude: 103, radiusMeters: 100 },
    expect: 403,
  });
  await exec({
    op: 'adminListOffices',
    folder: 'Offices and company',
    name: 'List offices',
    method: 'get',
    path: '/admin/offices',
    query: { includeInactive: 'true' },
    auth: 'superAdmin',
    expect: 200,
  });
  await exec({
    op: 'adminGetOffice',
    folder: 'Offices and company',
    name: 'Get office',
    method: 'get',
    path: '/admin/offices/:id',
    params: { id: officeId },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'superAdminUpdateOfficeById',
    folder: 'Offices and company',
    name: 'Update office',
    method: 'patch',
    path: '/admin/offices/:id',
    params: { id: branch.data.id },
    auth: 'superAdmin',
    body: { radiusMeters: 250, lateGraceMinutes: 15 },
    expect: 200,
  });
  await exec({
    op: 'superAdminDeactivateOffice',
    folder: 'Offices and company',
    name: 'Retire office',
    method: 'post',
    path: '/admin/offices/:id/deactivate',
    params: { id: branch.data.id },
    auth: 'superAdmin',
    expect: 200,
  });
  await exec({
    op: 'superAdminDeactivateOffice',
    folder: 'Offices and company',
    name: 'People still based there',
    exampleFor: 'Retire office',
    method: 'post',
    path: '/admin/offices/:id/deactivate',
    params: { id: officeId },
    auth: 'superAdmin',
    expect: 409,
  });
  await exec({
    op: 'superAdminReactivateOffice',
    folder: 'Offices and company',
    name: 'Restore office',
    method: 'post',
    path: '/admin/offices/:id/reactivate',
    params: { id: branch.data.id },
    auth: 'superAdmin',
    expect: 200,
  });
  await exec({
    op: 'adminGetCompany',
    folder: 'Offices and company',
    name: 'Company settings',
    method: 'get',
    path: '/admin/company',
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'superAdminUpdateCompany',
    folder: 'Offices and company',
    name: 'Change company timezone',
    method: 'patch',
    path: '/admin/company',
    auth: 'superAdmin',
    body: { timezone: 'Asia/Singapore' },
    expect: 200,
  });

  // Admin: teams
  const team = await exec({
    op: 'adminCreateTeam',
    folder: 'Admin: teams',
    name: 'Create team',
    method: 'post',
    path: '/admin/teams',
    auth: 'admin',
    body: { name: 'NDT Field Crew', officeId, memberIds: [mark.id, john.id] },
    expect: 201,
  });
  await exec({
    op: 'adminListTeams',
    folder: 'Admin: teams',
    name: 'List teams',
    method: 'get',
    path: '/admin/teams',
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminGetTeam',
    folder: 'Admin: teams',
    name: 'Get team',
    method: 'get',
    path: '/admin/teams/:id',
    params: { id: team.data.id },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminUpdateTeam',
    folder: 'Admin: teams',
    name: 'Update team',
    method: 'patch',
    path: '/admin/teams/:id',
    params: { id: team.data.id },
    auth: 'admin',
    body: { name: 'NDT Field Crew A', memberIds: [mark.id, john.id, sarah.id] },
    expect: 200,
  });
  await exec({
    op: 'adminCreateTask',
    folder: 'Admin: tasks',
    name: 'Assign to a team and one more person',
    exampleFor: 'Create task',
    method: 'post',
    path: '/admin/tasks',
    auth: 'admin',
    body: {
      title: 'Quarterly calibration, UT flaw detectors',
      teamId: team.data.id,
      assigneeIds: [sarah.id],
      priority: 'HIGH',
      dueDate: today,
      dueTime: '18:00',
    },
    expect: 201,
  });
  await exec({
    op: 'adminDeleteTeam',
    folder: 'Admin: teams',
    name: 'Delete team',
    method: 'delete',
    path: '/admin/teams/:id',
    params: { id: team.data.id },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'adminGetUserAttendance',
    folder: 'Admin: users',
    name: "A person's attendance history",
    method: 'get',
    path: '/admin/users/:id/attendance',
    params: { id: sarah.id },
    query: { month: today.slice(0, 7) },
    auth: 'admin',
    expect: 200,
  });

  // Notifications (the leave requests above were sent to the admin's inbox; let those writes land)
  await new Promise((resolve) => setTimeout(resolve, 500));
  const inboxPage = await exec({
    op: 'listMyNotifications',
    folder: 'Me',
    name: 'My notifications',
    method: 'get',
    path: '/me/notifications',
    query: { pageSize: '5' },
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'myUnreadNotificationCount',
    folder: 'Me',
    name: 'Unread notification count',
    method: 'get',
    path: '/me/notifications/unread-count',
    auth: 'admin',
    expect: 200,
  });
  const firstNotification = inboxPage.data.items[0]?.id as number | undefined;
  await exec({
    op: 'markMyNotificationsRead',
    folder: 'Me',
    name: 'Mark notifications read',
    method: 'post',
    path: '/me/notifications/read',
    auth: 'admin',
    body: firstNotification ? { ids: [firstNotification] } : {},
    expect: 200,
  });
  await exec({
    op: 'deleteMyNotification',
    folder: 'Me',
    name: 'Delete a notification',
    method: 'delete',
    path: '/me/notifications/:id',
    params: { id: firstNotification ?? 999999 },
    auth: 'admin',
    expect: firstNotification ? 200 : 404,
  });

  // Super admin: office (older apps)
  await exec({
    op: 'adminGetOwnOffice',
    folder: 'Super admin: office settings (older apps)',
    name: 'Office settings',
    method: 'get',
    path: '/admin/office',
    auth: 'admin',
    expect: 200,
  });
  await exec({
    op: 'superAdminUpdateOffice',
    folder: 'Super admin: office settings (older apps)',
    name: 'Update office settings',
    method: 'patch',
    path: '/admin/office',
    auth: 'superAdmin',
    body: {
      name: 'LEADS Office Geofence',
      address: '123 Aerospace Tech Park, Singapore',
      latitude: 1.417,
      longitude: 103.868,
      radiusMeters: 200,
      defaultShiftStart: '08:30',
      defaultShiftEnd: '17:30',
      lateGraceMinutes: 15,
      applyShiftToAllUsers: false,
    },
    expect: 200,
  });
  await exec({
    op: 'superAdminUpdateOffice',
    folder: 'Super admin: office settings (older apps)',
    name: 'Admin token (office settings)',
    exampleFor: 'Update office settings',
    method: 'patch',
    path: '/admin/office',
    auth: 'admin',
    body: { radiusMeters: 500 },
    expect: 403,
  });

  // Me: change password, then sign out
  await exec({
    op: 'changePassword',
    folder: 'Me',
    name: 'Change password',
    method: 'post',
    path: '/me/change-password',
    auth: 'anyone',
    body: { currentPassword: PASSWORD, newPassword: 'Changed-pass-1' },
    shownBody: '{\n  "currentPassword": "{{employeePassword}}",\n  "newPassword": "NewPassw0rd"\n}',
    expect: 200,
  });
  const relogin = await request(app)
    .post('/api/v1/auth/login')
    .send({ email: mark.email, password: 'Changed-pass-1' });
  // Signing in again ends the earlier session (one device at a time): log out with the new one.
  tokens.employee = relogin.body.data.accessToken;
  await exec({
    op: 'logout',
    folder: 'Sign out',
    name: 'Logout',
    method: 'post',
    path: '/auth/logout',
    auth: 'employee',
    body: { refreshToken: relogin.body.data.refreshToken },
    shownBody: '{\n  "refreshToken": "{{refreshToken}}"\n}',
    expect: 200,
  });

  // ------------------------------------------------------------------------------------------ Assemble
  const covered = new Set(captured.map((c) => c.op));
  const missing = [...operations.keys()].filter((op) => !covered.has(op));
  if (missing.length)
    throw new Error(`Operations in openapi.yaml without a documented request: ${missing.join(', ')}`);

  const items = new Map<string, Record<string, unknown>>();
  for (const c of captured.filter((x) => !x.exampleFor)) {
    items.set(c.name, {
      name: c.name,
      request: postmanRequest(c, describe(c)),
      response: [example(c, `${c.status} ${STATUS_TEXT[c.status] ?? ''}`.trim())],
      ...(c.test
        ? { event: [{ listen: 'test', script: { type: 'text/javascript', exec: c.test.split('\n') } }] }
        : {}),
      _folder: c.folder,
    });
  }
  for (const c of captured.filter((x) => x.exampleFor)) {
    const target = items.get(c.exampleFor!);
    if (!target) throw new Error(`exampleFor "${c.exampleFor}" not found`);
    (target.response as unknown[]).push(example(c, `${c.status} ${c.name}`));
  }

  const folders = FOLDERS.map(([name, description]) => ({
    name,
    description,
    item: [...items.values()]
      .filter((i) => i._folder === name)
      .map(({ _folder, ...rest }) => {
        void _folder;
        return rest;
      }),
  }));
  const unplaced = [...items.values()].filter((i) => !FOLDERS.some(([n]) => n === i._folder));
  if (unplaced.length)
    throw new Error(`Requests with an unknown folder: ${unplaced.map((i) => i.name).join(', ')}`);

  const collection = {
    info: {
      name: 'LEADS Attendance API',
      description: [
        spec.info.description.trim(),
        '',
        '**Using this collection**',
        '- Set `baseUrl` (e.g. `http://192.168.1.8:5000/api/v1` behind IIS, or `http://localhost:4000/api/v1`).',
        '- Fill in the `*Email` / `*Password` variables, then run a Login request: it stores the token',
        '  (`superAdminToken`, `adminToken` or `employeeToken`) that the other requests use.',
        '- Each request lists who may call it, every field, and every possible response. Open the saved examples',
        '  to see real responses (generated from the API itself; tokens replaced with placeholders).',
        '- IDs in paths and bodies are from the example data; replace them with IDs from your own responses.',
      ].join('\n'),
      schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
    },
    variable: [
      { key: 'baseUrl', value: 'http://localhost:4000/api/v1' },
      { key: 'superAdminEmail', value: 'superadmin@leads-ndt.com' },
      { key: 'superAdminPassword', value: '' },
      { key: 'adminEmail', value: '' },
      { key: 'adminPassword', value: '' },
      { key: 'employeeEmail', value: '' },
      { key: 'employeePassword', value: '' },
      { key: 'superAdminToken', value: '' },
      { key: 'adminToken', value: '' },
      { key: 'employeeToken', value: '' },
      { key: 'refreshToken', value: '' },
    ],
    item: folders,
  };

  const out = 'docs/postman/LEADS-Attendance.postman_collection.json';
  fs.writeFileSync(out, JSON.stringify(collection, null, 2) + '\n');
  const requests = folders.reduce((n, f) => n + f.item.length, 0);
  const examples = folders.reduce(
    (n, f) => n + f.item.reduce((m, i) => m + (i.response as unknown[]).length, 0),
    0,
  );
  console.log(
    `Wrote ${out}: ${requests} requests, ${examples} saved examples, all ${operations.size} operations.`,
  );
}

main()
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await closePool();
    fs.rmSync(path.resolve(process.env.UPLOAD_DIR!), { recursive: true, force: true });
  });
