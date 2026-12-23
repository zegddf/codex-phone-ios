'use strict';

const fs = require('node:fs');
const path = require('node:path');

class StateStore {
  constructor(directory) {
    this.directory = directory;
    this.filename = path.join(directory, 'sessions.json');
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.sessions = [];
    this.settings = {};
    try {
      const stat = fs.lstatSync(this.filename);
      if (!stat.isFile() || stat.size > 24 * 1024 * 1024) throw new Error('INVALID_STATE');
      const data = JSON.parse(fs.readFileSync(this.filename, 'utf8'));
      if (Array.isArray(data.sessions)) {
        this.sessions = data.sessions.filter(s => s && typeof s.id === 'string' && Array.isArray(s.messages)).slice(0, 100);
        for (const session of this.sessions) {
          session.messages = session.messages.slice(-500);
          for (const message of session.messages) {
            if (message.status === 'running') message.status = 'interrupted';
          }
        }
      }
      if (data.settings && typeof data.settings === 'object') {
        this.settings = { model: data.settings.model, baseUrl: data.settings.baseUrl };
      }
    } catch (error) {
      if (error.code !== 'ENOENT') this.loadWarning = '已有会话记录无法读取，原文件已保留。';
    }
  }

  scheduleSave() {
    if (this.timer || this.loadWarning) return;
    this.timer = setTimeout(() => { this.timer = null; this.save(); }, 120);
    this.timer.unref?.();
  }

  save() {
    if (this.loadWarning) return;
    clearTimeout(this.timer);
    this.timer = null;
    const temporary = path.join(this.directory, `.sessions-${process.pid}.tmp`);
    const text = JSON.stringify({ version: 1, settings: this.settings, sessions: this.sessions });
    try {
      const fd = fs.openSync(temporary, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      try { fs.writeFileSync(fd, text); } finally { fs.closeSync(fd); }
      fs.renameSync(temporary, this.filename);
    } catch {
      try { fs.unlinkSync(temporary); } catch {}
      this.saveWarning = '会话记录保存失败，请检查存储空间与目录权限。';
    }
  }

  close() { this.save(); }
}

module.exports = { StateStore };
