'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const config = fs.existsSync(path.join(__dirname, 'license-config.cjs'))
  ? require('./license-config.cjs')
  : require('./license-config.example.cjs');

function getDeviceIdentity() {
  let machineId;
  if (process.platform === 'win32') {
    try {
      const output = execFileSync('reg.exe', [
        'query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid', '/reg:64',
      ], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      machineId = output.match(/MachineGuid\s+REG_SZ\s+(\S+)/i)?.[1];
    } catch { /* Use persistent installation identity if the OS ID is unavailable. */ }
  } else {
    for (const file of ['/etc/machine-id', '/var/lib/dbus/machine-id']) {
      try { machineId = fs.readFileSync(file, 'utf8').trim(); break; } catch { /* Try next. */ }
    }
  }
  return machineId ? crypto.createHash('sha256').update(machineId).digest('hex') : null;
}

class LicenseManager {
  constructor({ directory, safeStorage, version, fetchImpl = fetch, now = Date.now, identity = getDeviceIdentity() }) {
    this.directory = directory;
    this.storage = safeStorage;
    this.version = version;
    this.fetch = fetchImpl;
    this.now = now;
    this.file = path.join(directory, 'license.dat');

    fs.mkdirSync(directory, { recursive: true });
    if (!identity) {
      const file = path.join(directory, 'installation-id');
      try { identity = fs.readFileSync(file, 'utf8').trim(); } catch { /* First run. */ }
      if (!identity) {
        identity = crypto.randomUUID();
        fs.writeFileSync(file, identity, { mode: 0o600 });
      }
    }
    this.deviceId = crypto.createHash('sha256').update(`${config.productId}:${identity}`).digest('hex').slice(0, 32);
    this.hwId = crypto.createHash('sha256').update(identity).digest('hex');
    this.status = { valid: false, reason: 'أدخل مفتاح الترخيص لتفعيل نظام الصياغ.' };
    this.pending = Promise.resolve();
  }

  // Serialize activation, validation and deactivation so an older response cannot overwrite a newer one.
  exclusive(action) {
    const result = this.pending.then(action);
    this.pending = result.catch(() => {});
    return result;
  }

  // Electron 44+ ships an async safeStorage API while older runtimes expose
  // only the synchronous one. Support both and await whichever is present.
  async encryptionAvailable() {
    try {
      if (typeof this.storage.isAsyncEncryptionAvailable === 'function') {
        if (!(await this.storage.isAsyncEncryptionAvailable())) return false;
      } else if (typeof this.storage.isEncryptionAvailable === 'function') {
        if (!this.storage.isEncryptionAvailable()) return false;
      } else {
        return false;
      }
      if (typeof this.storage.getSelectedStorageBackend === 'function' &&
          this.storage.getSelectedStorageBackend() === 'basic_text') return false;
      return true;
    } catch { return false; }
  }

  async encryptText(text) {
    if (typeof this.storage.encryptStringAsync === 'function') {
      return this.storage.encryptStringAsync(text);
    }
    return this.storage.encryptString(text);
  }

  async decryptText(data) {
    if (typeof this.storage.decryptStringAsync === 'function') {
      const value = await this.storage.decryptStringAsync(data);
      return typeof value === 'string' ? value : value && value.result;
    }
    return this.storage.decryptString(data);
  }

  async read() {
    try {
      if (!(await this.encryptionAvailable())) return null;
      const plain = await this.decryptText(fs.readFileSync(this.file));
      if (typeof plain !== 'string') return null;
      const local = JSON.parse(plain);
      if (local.product_id !== config.productId || local.device_id !== this.deviceId ||
          typeof local.key !== 'string' || !local.key) return null;
      return local;
    } catch { return null; }
  }

  async write(local) {
    if (!(await this.encryptionAvailable())) throw new Error('التخزين المشفّر غير متاح على هذا الجهاز.');
    const temporary = `${this.file}.tmp`;
    const encrypted = await this.encryptText(JSON.stringify(local));
    const data = Buffer.isBuffer(encrypted) ? encrypted : Buffer.from(encrypted);
    fs.writeFileSync(temporary, data, { mode: 0o600 });
    fs.renameSync(temporary, this.file);
  }

  async request(name, body) {
    if (this.fetch === globalThis.fetch && (!config.supabaseUrl || !config.publishableKey)) {
      return { error: 'أكمل إعداد خدمة التراخيص على حاسوب المحل.' };
    }
    let response;
    try {
      response = await this.fetch(`${config.supabaseUrl}/functions/v1/${name}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', apikey: config.publishableKey },
        body: JSON.stringify({ ...body, product_id: config.productId, device_id: this.deviceId, hw_id: this.hwId }),
        signal: AbortSignal.timeout(12000),
        redirect: 'error',
      });
    } catch { return { unavailable: true, error: 'تعذر الاتصال بخادم التراخيص. تحقق من اتصال الإنترنت.' }; }
    if (response.status >= 500 || response.status === 429) {
      return { unavailable: true, error: 'خادم التراخيص غير متاح مؤقتاً. حاول لاحقاً.' };
    }
    if (!response.ok) return { error: 'تعذر التحقق من الترخيص. يرجى مراجعة مسؤول النظام.' };
    try {
      const data = await response.json();
      if (!data || typeof data !== 'object' || Array.isArray(data)) return { error: 'استجابة خادم الترخيص غير صالحة.' };
      return data._offline ? { unavailable: true, error: data.error } : data;
    } catch { return { error: 'استجابة خادم الترخيص غير صالحة.' }; }
  }

  publicStatus(local, offline = false) {
    return {
      valid: true, offline, productId: config.productId, deviceId: this.deviceId,
      customer: local.customer || '', tier: local.tier || '', expiresAt: local.expires_at,
      devicesUsed: local.devices_used, maxDevices: local.max_devices,
      lastValidated: local.last_validated,
      offlineUntil: Math.min(local.last_validated + config.offlineGraceMs,
        local.expires_at ? Date.parse(`${local.expires_at}T23:59:59.999Z`) : Infinity),
    };
  }

  async offlineStatus(local) {
    const now = this.now();
    const last = local.last_validated;
    const seen = local.last_seen;
    const expiry = local.expires_at;
    if (!Number.isFinite(last) || !Number.isFinite(seen) || now < last || now < seen) {
      return { valid: false, reason: 'تعذر التحقق من وقت الجهاز. اتصل بالإنترنت للتحقق من الترخيص.' };
    }
    if (expiry !== null && (typeof expiry !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(expiry) ||
        !Number.isFinite(Date.parse(`${expiry}T23:59:59.999Z`)))) {
      return { valid: false, reason: 'بيانات الترخيص غير صالحة. اتصل بالإنترنت.' };
    }
    if (expiry && new Date(now).toISOString().slice(0, 10) > expiry) {
      return { valid: false, reason: 'انتهت صلاحية الترخيص.' };
    }
    if (now - last >= config.offlineGraceMs) {
      return { valid: false, reason: 'انتهت مهلة العمل دون إنترنت (7 أيام). اتصل بالإنترنت للتحقق من الترخيص.' };
    }
    await this.write({ ...local, last_seen: now });
    return this.publicStatus(local, true);
  }

  async saveVerified(key, response) {
    // An omitted expiry is not equivalent to a permanent license.
    if (response.expires_at !== null && (typeof response.expires_at !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(response.expires_at) ||
        !Number.isFinite(Date.parse(`${response.expires_at}T23:59:59.999Z`)))) {
      throw new Error('بيانات انتهاء الترخيص غير صالحة.');
    }
    const local = {
      product_id: config.productId, device_id: this.deviceId, key,
      customer: response.customer, tier: response.tier, expires_at: response.expires_at,
      devices_used: response.devices_used, max_devices: response.max_devices,
      last_validated: this.now(), last_seen: this.now(),
    };
    await this.write(local);
    return this.publicStatus(local);
  }

  // Confirm a key activated by the installer against the license server before
  // trusting it. The installer's pending file is unauthenticated, so it is only
  // treated as a key hint and must pass an online validation first.
  adoptPending(key) {
    return this.exclusive(async () => {
      if (typeof key !== 'string' || !key.trim() || key.trim().length > 256) {
        return { valid: false, reason: 'أدخل كود ترخيص صالحاً.' };
      }
      if (!(await this.encryptionAvailable())) return { valid: false, reason: 'التخزين المشفّر غير متاح على هذا الجهاز.' };
      const normalized = key.trim().toUpperCase();
      const response = await this.request('validate', { key: normalized });
      if (response.unavailable) {
        return { valid: false, unavailable: true, reason: response.error || 'تعذر الاتصال بخادم التراخيص. تحقق من اتصال الإنترنت.' };
      }
      if (response.valid !== true) {
        return { valid: false, reason: response.error || 'كود الترخيص غير صالح أو غير مفعّل لهذا الجهاز.' };
      }
      try { this.status = await this.saveVerified(normalized, response); }
      catch (error) { return { valid: false, reason: error.message }; }
      return this.status;
    });
  }

  activate(key) {
    return this.exclusive(async () => {
      if (typeof key !== 'string' || !key.trim() || key.trim().length > 256) {
        return { valid: false, reason: 'أدخل مفتاح ترخيص صالحاً.' };
      }
      if (!(await this.encryptionAvailable())) return { valid: false, reason: 'التخزين المشفّر غير متاح على هذا الجهاز.' };
      key = key.trim().toUpperCase();
      const response = await this.request('activate', { key });
      if (response.success !== true) return { valid: false, reason: response.error || 'تعذر تفعيل الترخيص.' };
      try { this.status = await this.saveVerified(key, response); }
      catch (error) { return { valid: false, reason: error.message }; }
      return this.status;
    });
  }

  validate() {
    return this.exclusive(async () => {
      const local = await this.read();
      if (!local) return (this.status = fs.existsSync(this.file)
        ? { valid: false, reason: 'تعذر قراءة بيانات الترخيص. أعد التفعيل.' }
        : { valid:false });
      const response = await this.request('validate', { key: local.key });
      try {
        if (response.unavailable) this.status = await this.offlineStatus(local);
        else if (response.valid === true) this.status = await this.saveVerified(local.key, response);
        else {
          // Persist revocation: a later disconnected launch must not revive the cached license.
          if (response.valid === false) fs.rmSync(this.file, { force: true });
          this.status = { valid: false, reason: response.error || 'تعذر التحقق من الترخيص.' };
        }
      } catch (error) { this.status = { valid: false, reason: error.message }; }
      return this.status;
    });
  }

  deactivate() {
    return this.exclusive(async () => {
      const local = await this.read();
      if (local) {
        const response = await this.request('deactivate', { key: local.key });
        if (response.success !== true) return { success: false, reason: response.error || 'تعذر إلغاء التفعيل. حاول عند توفر الإنترنت.' };
      }
      fs.rmSync(this.file, { force: true });
      this.status = { valid: false, reason: 'تم إلغاء تفعيل هذا الجهاز. يمكنك إدخال مفتاح آخر.' };
      return { success: true };
    });
  }
}

module.exports = { LicenseManager };
