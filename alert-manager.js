const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const DEFAULT_OPTIONS = {
  dbDir: '',
  maxRecords: 100000,
  flushInterval: 5000
};

class AlertManager extends EventEmitter {
  constructor(options = {}) {
    super();
    this.options = { ...DEFAULT_OPTIONS, ...options };
    this.alerts = [];
    this.isDirty = false;
    this.flushTimer = null;
    this.dbFilePath = '';
    this.isInitialized = false;
  }

  async init(dbDir) {
    if (this.isInitialized) return;

    if (dbDir) {
      this.options.dbDir = dbDir;
    }

    if (!this.options.dbDir) {
      this.options.dbDir = path.join(require('os').homedir(), '.system-monitor');
    }

    if (!fs.existsSync(this.options.dbDir)) {
      fs.mkdirSync(this.options.dbDir, { recursive: true });
    }

    this.dbFilePath = path.join(this.options.dbDir, 'alerts.db.json');
    await this._loadFromDisk();

    this.flushTimer = setInterval(() => {
      this._flush();
    }, this.options.flushInterval);

    this.isInitialized = true;
    this.emit('initialized', { count: this.alerts.length });
  }

  async _loadFromDisk() {
    if (!fs.existsSync(this.dbFilePath)) {
      this.alerts = [];
      return;
    }

    try {
      const content = fs.readFileSync(this.dbFilePath, 'utf-8');
      const data = JSON.parse(content);
      this.alerts = Array.isArray(data) ? data : [];
    } catch (err) {
      console.error('加载告警数据库失败:', err);
      this.alerts = [];
      const backupPath = this.dbFilePath + '.bak';
      try {
        fs.copyFileSync(this.dbFilePath, backupPath);
      } catch {}
    }
  }

  async _flush() {
    if (!this.isDirty || this.alerts.length === 0) return;

    try {
      const data = JSON.stringify(this.alerts);
      fs.writeFileSync(this.dbFilePath, data, 'utf-8');
      this.isDirty = false;
      this.emit('flushed', { count: this.alerts.length });
    } catch (err) {
      this.emit('error', { type: 'flush', error: err.message });
      console.error('保存告警数据库失败:', err);
    }
  }

  async addAlert(alert) {
    if (!this.isInitialized) {
      await this.init();
    }

    const alertRecord = {
      id: Date.now() + '_' + Math.random().toString(36).substr(2, 9),
      type: alert.type || 'unknown',
      level: alert.level || 'warning',
      message: alert.message || '',
      value: alert.value || 0,
      threshold: alert.threshold || 0,
      timestamp: alert.timestamp || new Date().toISOString(),
      durationMs: alert.durationMs || 0,
      processInfo: alert.processInfo || null,
      systemSnapshot: alert.systemSnapshot || null,
      acknowledged: false,
      acknowledgedAt: null
    };

    this.alerts.unshift(alertRecord);

    if (this.alerts.length > this.options.maxRecords) {
      this.alerts = this.alerts.slice(0, this.options.maxRecords);
    }

    this.isDirty = true;
    this.emit('alert-added', alertRecord);

    return alertRecord;
  }

  async queryAlerts(options = {}) {
    if (!this.isInitialized) {
      await this.init();
    }

    const {
      startTime,
      endTime,
      types,
      levels,
      keyword,
      limit = 100,
      offset = 0
    } = options;

    let results = [...this.alerts];

    if (startTime) {
      results = results.filter(a => a.timestamp >= startTime);
    }
    if (endTime) {
      results = results.filter(a => a.timestamp <= endTime);
    }
    if (types && types.length > 0) {
      results = results.filter(a => types.includes(a.type));
    }
    if (levels && levels.length > 0) {
      results = results.filter(a => levels.includes(a.level));
    }
    if (keyword) {
      const kw = keyword.toLowerCase();
      results = results.filter(a =>
        a.message.toLowerCase().includes(kw) ||
        a.type.toLowerCase().includes(kw)
      );
    }

    const total = results.length;
    const paginated = results.slice(offset, offset + limit);

    return {
      data: paginated,
      total,
      hasMore: offset + limit < total
    };
  }

  async getStatistics(options = {}) {
    if (!this.isInitialized) {
      await this.init();
    }

    const { startTime, endTime } = options;

    let filtered = [...this.alerts];

    if (startTime) {
      filtered = filtered.filter(a => a.timestamp >= startTime);
    }
    if (endTime) {
      filtered = filtered.filter(a => a.timestamp <= endTime);
    }

    const typeStats = {};
    const levelStats = {};
    const hourlyStats = {};
    const dailyStats = {};

    for (let i = 0; i < 24; i++) {
      hourlyStats[i] = 0;
    }

    filtered.forEach(alert => {
      if (!typeStats[alert.type]) {
        typeStats[alert.type] = { count: 0, critical: 0, warning: 0 };
      }
      typeStats[alert.type].count++;
      if (alert.level === 'critical') {
        typeStats[alert.type].critical++;
      } else {
        typeStats[alert.type].warning++;
      }

      if (!levelStats[alert.level]) {
        levelStats[alert.level] = 0;
      }
      levelStats[alert.level]++;

      const dt = new Date(alert.timestamp);
      const hour = dt.getHours();
      hourlyStats[hour]++;

      const dayKey = dt.toISOString().slice(0, 10);
      if (!dailyStats[dayKey]) {
        dailyStats[dayKey] = { total: 0, critical: 0, warning: 0 };
      }
      dailyStats[dayKey].total++;
      if (alert.level === 'critical') {
        dailyStats[dayKey].critical++;
      } else {
        dailyStats[dayKey].warning++;
      }
    });

    const heatmapData = [];
    for (let h = 0; h < 24; h++) {
      heatmapData.push({
        hour: h,
        count: hourlyStats[h]
      });
    }

    const topProcesses = {};
    filtered.forEach(alert => {
      if (alert.processInfo && alert.processInfo.name) {
        const name = alert.processInfo.name;
        if (!topProcesses[name]) {
          topProcesses[name] = { count: 0, cpu: 0, mem: 0 };
        }
        topProcesses[name].count++;
        topProcesses[name].cpu += alert.processInfo.cpu || 0;
        topProcesses[name].mem += alert.processInfo.mem || 0;
      }
    });

    const sortedProcesses = Object.entries(topProcesses)
      .map(([name, stats]) => ({
        name,
        count: stats.count,
        avgCpu: stats.count > 0 ? parseFloat((stats.cpu / stats.count).toFixed(2)) : 0,
        avgMem: stats.count > 0 ? parseFloat((stats.mem / stats.count).toFixed(2)) : 0
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    return {
      total: filtered.length,
      criticalCount: levelStats.critical || 0,
      warningCount: levelStats.warning || 0,
      typeStats,
      levelStats,
      hourlyStats: heatmapData,
      dailyStats,
      topProcesses: sortedProcesses
    };
  }

  async exportToCSV(options = {}) {
    if (!this.isInitialized) {
      await this.init();
    }

    const result = await this.queryAlerts({
      ...options,
      limit: this.options.maxRecords,
      offset: 0
    });

    const headers = [
      'ID',
      '时间',
      '告警类型',
      '严重程度',
      '告警消息',
      '触发数值',
      '阈值',
      '持续时间(ms)',
      '关联进程名称',
      '关联进程PID',
      '关联进程CPU(%)',
      '关联进程内存(%)',
      '是否已确认',
      '确认时间'
    ];

    const rows = result.data.map(alert => {
      const proc = alert.processInfo || {};
      return [
        alert.id,
        alert.timestamp,
        this._getTypeName(alert.type),
        this._getLevelName(alert.level),
        `"${(alert.message || '').replace(/"/g, '""')}"`,
        alert.value,
        alert.threshold,
        alert.durationMs,
        proc.name ? `"${proc.name.replace(/"/g, '""')}"` : '',
        proc.pid || '',
        proc.cpu || '',
        proc.mem || '',
        alert.acknowledged ? '是' : '否',
        alert.acknowledgedAt || ''
      ].join(',');
    });

    return headers.join(',') + '\n' + rows.join('\n') + '\n';
  }

  _getTypeName(type) {
    const names = {
      cpu: 'CPU使用率',
      memory: '内存使用率',
      disk: '磁盘使用率',
      network: '网络流量'
    };
    return names[type] || type;
  }

  _getLevelName(level) {
    const names = {
      critical: '严重',
      warning: '警告',
      info: '信息'
    };
    return names[level] || level;
  }

  async acknowledgeAlert(id) {
    const alert = this.alerts.find(a => a.id === id);
    if (alert) {
      alert.acknowledged = true;
      alert.acknowledgedAt = new Date().toISOString();
      this.isDirty = true;
      this.emit('alert-updated', alert);
    }
    return alert;
  }

  async deleteAlerts(ids) {
    const beforeCount = this.alerts.length;
    this.alerts = this.alerts.filter(a => !ids.includes(a.id));
    const deletedCount = beforeCount - this.alerts.length;
    if (deletedCount > 0) {
      this.isDirty = true;
      this.emit('alerts-deleted', { count: deletedCount });
    }
    return deletedCount;
  }

  async clearOldAlerts(daysToKeep) {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - daysToKeep);
    const cutoffStr = cutoffDate.toISOString();

    const beforeCount = this.alerts.length;
    this.alerts = this.alerts.filter(a => a.timestamp >= cutoffStr);
    const deletedCount = beforeCount - this.alerts.length;

    if (deletedCount > 0) {
      this.isDirty = true;
      await this._flush();
      this.emit('alerts-cleared', { count: deletedCount });
    }

    return deletedCount;
  }

  getAlertCount() {
    return this.alerts.length;
  }

  async close() {
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    await this._flush();
    this.isInitialized = false;
  }
}

module.exports = AlertManager;
