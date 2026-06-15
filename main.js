const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const si = require('systeminformation');
const path = require('path');
const fs = require('fs');
const LogManager = require('./log-manager');
const AlertManager = require('./alert-manager');

let mainWindow;
let monitoringInterval = null;
let alertThresholds = {
  cpu: 80,
  memory: 80,
  disk: 90,
  network: 100
};
let alertHistory = [];
let activeAlerts = {};
let maxHistoryPoints = 60;
let logIntervalMs = 60000;
let splitStrategy = 'daily';
let maxFileSize = 50 * 1024 * 1024;

let logManager = null;
let alertManager = null;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 680,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false
    },
    icon: path.join(__dirname, 'assets', 'icon.png')
  });

  mainWindow.loadFile('index.html');
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

app.whenReady().then(async () => {
  createWindow();
  
  alertManager = new AlertManager();
  await alertManager.init(path.join(app.getPath('userData'), 'alert-db'));
  
  startMonitoring();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on('window-all-closed', async () => {
  stopMonitoring();
  if (logManager) {
    await logManager.stop();
  }
  if (alertManager) {
    await alertManager.close();
  }
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

function startMonitoring() {
  if (monitoringInterval) return;
  
  monitoringInterval = setInterval(async () => {
    try {
      const data = await collectSystemData();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('system-data', data);
      }
      checkAlerts(data);
      
      if (logManager && logManager.isLogging) {
        logManager.addRecord(data);
      }
    } catch (err) {
      console.error('数据采集错误:', err);
    }
  }, 2000);
}

function stopMonitoring() {
  if (monitoringInterval) {
    clearInterval(monitoringInterval);
    monitoringInterval = null;
  }
}

async function collectSystemData() {
  const [cpu, mem, fsSize, networkStats, processes] = await Promise.all([
    si.currentLoad(),
    si.mem(),
    si.fsSize(),
    si.networkStats(),
    si.processes()
  ]);

  const cpuUsage = cpu.currentLoad;
  const memoryUsage = (mem.active / mem.total) * 100;
  
  let diskUsage = 0;
  if (fsSize && fsSize.length > 0) {
    const mainDisk = fsSize[0];
    diskUsage = mainDisk.use;
  }

  let networkUp = 0;
  let networkDown = 0;
  if (networkStats && networkStats.length > 0) {
    networkStats.forEach(iface => {
      networkUp += iface.tx_sec || 0;
      networkDown += iface.rx_sec || 0;
    });
  }

  const topProcesses = processes.list
    .sort((a, b) => b.cpu - a.cpu)
    .slice(0, 10)
    .map(p => ({
      pid: p.pid,
      name: p.name,
      cpu: parseFloat(p.cpu.toFixed(2)),
      mem: parseFloat(p.mem.toFixed(2)),
      memBytes: Math.round(p.memVsz || p.memRss || 0)
    }));

  return {
    timestamp: new Date().toISOString(),
    cpu: {
      usage: parseFloat(cpuUsage.toFixed(2)),
      cores: cpu.cpus.length,
      coresLoad: cpu.cpus.map(c => parseFloat(c.load.toFixed(2)))
    },
    memory: {
      usage: parseFloat(memoryUsage.toFixed(2)),
      total: mem.total,
      used: mem.active,
      free: mem.available
    },
    disk: {
      usage: parseFloat(diskUsage.toFixed(2)),
      total: fsSize[0] ? fsSize[0].size : 0,
      used: fsSize[0] ? fsSize[0].used : 0,
      fs: fsSize[0] ? fsSize[0].fs : '',
      mount: fsSize[0] ? fsSize[0].mount : ''
    },
    network: {
      up: networkUp,
      down: networkDown,
      upMB: parseFloat((networkUp / 1024 / 1024).toFixed(2)),
      downMB: parseFloat((networkDown / 1024 / 1024).toFixed(2))
    },
    topProcesses
  };
}

function getTopProcessByType(data, type) {
  if (!data.topProcesses || data.topProcesses.length === 0) return null;
  const sorted = [...data.topProcesses].sort((a, b) => {
    if (type === 'memory') return b.mem - a.mem;
    return b.cpu - a.cpu;
  });
  return sorted[0] || null;
}

function checkAlerts(data) {
  const alerts = [];
  const now = Date.now();
  const alertTypes = [
    { key: 'cpu', threshold: alertThresholds.cpu, criticalThreshold: 95, usage: data.cpu.usage, name: 'CPU使用率' },
    { key: 'memory', threshold: alertThresholds.memory, criticalThreshold: 95, usage: data.memory.usage, name: '内存使用率' },
    { key: 'disk', threshold: alertThresholds.disk, criticalThreshold: 98, usage: data.disk.usage, name: '磁盘使用率' }
  ];

  alertTypes.forEach(({ key, threshold, criticalThreshold, usage, name }) => {
    const isActive = usage >= threshold;
    
    if (isActive) {
      if (!activeAlerts[key]) {
        activeAlerts[key] = {
          startTime: now,
          startTimeISO: data.timestamp,
          maxValue: usage,
          lastValue: usage,
          processInfo: getTopProcessByType(data, key)
        };
      } else {
        activeAlerts[key].lastValue = usage;
        activeAlerts[key].maxValue = Math.max(activeAlerts[key].maxValue, usage);
        activeAlerts[key].processInfo = getTopProcessByType(data, key);
      }

      const durationMs = now - activeAlerts[key].startTime;
      const level = usage >= criticalThreshold ? 'critical' : 'warning';
      
      alerts.push({
        type: key,
        level,
        message: `${name}过高: ${usage.toFixed(1)}%`,
        value: parseFloat(usage.toFixed(2)),
        threshold,
        timestamp: data.timestamp,
        durationMs,
        processInfo: activeAlerts[key].processInfo,
        systemSnapshot: {
          cpu: data.cpu.usage,
          memory: data.memory.usage,
          disk: data.disk.usage,
          networkUp: data.network.upMB,
          networkDown: data.network.downMB
        }
      });
    } else {
      if (activeAlerts[key]) {
        delete activeAlerts[key];
      }
    }
  });
  
  if (alerts.length > 0) {
    alerts.forEach(alert => {
      if (alertManager) {
        alertManager.addAlert(alert);
      }
    });

    alertHistory.unshift(...alerts);
    if (alertHistory.length > 100) {
      alertHistory = alertHistory.slice(0, 100);
    }
    
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('alerts', alerts);
    }
  }
}

ipcMain.on('start-logging', async (event) => {
  if (logManager && logManager.isLogging) {
    event.reply('logging-status', getLoggingStatus());
    return;
  }

  const result = await dialog.showOpenDialog(mainWindow, {
    title: '选择日志保存目录',
    defaultPath: app.getPath('documents'),
    properties: ['openDirectory', 'createDirectory']
  });

  if (result.canceled || result.filePaths.length === 0) {
    event.reply('logging-status', { running: false, file: '' });
    return;
  }

  const logDir = result.filePaths[0];

  logManager = new LogManager({
    splitStrategy,
    maxFileSize,
    flushInterval: Math.max(2000, logIntervalMs),
    logDir,
    baseName: 'performance_log'
  });

  logManager.on('file-created', (info) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('log-file-created', info);
    }
  });

  logManager.on('flushed', (info) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('log-flushed', info);
    }
  });

  logManager.on('error', (err) => {
    console.error('日志管理错误:', err);
  });

  try {
    await logManager.start();
    event.reply('logging-status', getLoggingStatus());
  } catch (err) {
    event.reply('logging-status', { running: false, file: '', error: err.message });
  }
});

ipcMain.on('stop-logging', async (event) => {
  if (logManager) {
    await logManager.stop();
  }
  event.reply('logging-status', getLoggingStatus());
});

ipcMain.on('get-logging-status', (event) => {
  event.reply('logging-status', getLoggingStatus());
});

function getLoggingStatus() {
  if (!logManager) {
    return { running: false, file: '', records: 0, files: [] };
  }
  return {
    running: logManager.isLogging,
    file: logManager.getCurrentFile(),
    records: logManager.getCurrentRecordCount(),
    totalRecords: logManager.getTotalRecordCount(),
    files: logManager.getFileList()
  };
}

ipcMain.on('get-alert-history', (event) => {
  event.reply('alert-history', alertHistory);
});

ipcMain.on('update-thresholds', (event, thresholds) => {
  alertThresholds = { ...alertThresholds, ...thresholds };
  if (thresholds.splitStrategy) {
    splitStrategy = thresholds.splitStrategy;
  }
  if (thresholds.maxFileSize) {
    maxFileSize = thresholds.maxFileSize;
  }
  event.reply('thresholds-updated', { ...alertThresholds, splitStrategy, maxFileSize });
});

ipcMain.on('get-thresholds', (event) => {
  event.reply('thresholds-data', { ...alertThresholds, splitStrategy, maxFileSize });
});

ipcMain.on('export-report', async (event, options = {}) => {
  if (!logManager) {
    event.reply('export-error', { error: '未启动日志记录' });
    return;
  }

  const totalRecords = logManager.getTotalRecordCount();
  if (totalRecords === 0) {
    event.reply('export-error', { error: '没有可导出的数据' });
    return;
  }

  const filters = [];
  if (options.startTime) filters.push(`开始时间: ${options.startTime}`);
  if (options.endTime) filters.push(`结束时间: ${options.endTime}`);
  const filterStr = filters.length > 0 ? `_${filters.map(f => f.replace(/[:\s]/g, '-')).join('_')}` : '';

  const result = await dialog.showSaveDialog(mainWindow, {
    title: '导出性能报告',
    defaultPath: `performance_report_${new Date().toISOString().slice(0, 10)}${filterStr}.${options.format || 'csv'}`,
    filters: [
      { name: 'CSV 文件', extensions: ['csv'] },
      { name: 'JSON 文件', extensions: ['json'] }
    ]
  });

  if (result.canceled) return;

  const filePath = result.filePath;
  const format = filePath.endsWith('.csv') ? 'csv' : 'json';
  
  try {
    const exportResult = await logManager.exportReport({
      format,
      outputPath: filePath,
      startTime: options.startTime,
      endTime: options.endTime,
      includeProcesses: options.includeProcesses !== false
    });
    
    event.reply('export-success', { 
      file: filePath, 
      count: exportResult.totalExported 
    });
  } catch (err) {
    event.reply('export-error', { error: err.message });
  }
});

ipcMain.on('query-history', async (event, options = {}) => {
  if (!logManager) {
    event.reply('history-result', { data: [], total: 0, hasMore: false });
    return;
  }

  try {
    const result = await logManager.queryRecords(options);
    event.reply('history-result', result);
  } catch (err) {
    event.reply('history-result', { data: [], total: 0, hasMore: false, error: err.message });
  }
});

ipcMain.on('get-log-files', (event) => {
  if (!logManager) {
    event.reply('log-files', []);
    return;
  }
  event.reply('log-files', logManager.getFileList());
});

ipcMain.on('set-log-interval', (event, ms) => {
  logIntervalMs = ms;
  event.reply('log-interval-updated', logIntervalMs);
});

ipcMain.on('delete-old-logs', async (event, daysToKeep) => {
  if (!logManager) {
    event.reply('old-logs-deleted', { count: 0 });
    return;
  }
  
  try {
    const count = await logManager.deleteOldFiles(daysToKeep);
    event.reply('old-logs-deleted', { count });
  } catch (err) {
    event.reply('export-error', { error: err.message });
  }
});

ipcMain.on('get-history-data', (event) => {
  event.reply('history-data', []);
});

ipcMain.on('query-alerts', async (event, options = {}) => {
  if (!alertManager) {
    event.reply('alerts-query-result', { data: [], total: 0, hasMore: false });
    return;
  }
  try {
    const result = await alertManager.queryAlerts(options);
    event.reply('alerts-query-result', result);
  } catch (err) {
    event.reply('alerts-query-result', { data: [], total: 0, hasMore: false, error: err.message });
  }
});

ipcMain.on('get-alert-statistics', async (event, options = {}) => {
  if (!alertManager) {
    event.reply('alert-statistics', {
      total: 0, criticalCount: 0, warningCount: 0,
      typeStats: {}, levelStats: {}, hourlyStats: [], dailyStats: {}, topProcesses: []
    });
    return;
  }
  try {
    const stats = await alertManager.getStatistics(options);
    event.reply('alert-statistics', stats);
  } catch (err) {
    event.reply('alert-statistics-error', { error: err.message });
  }
});

ipcMain.on('export-alerts-csv', async (event, options = {}) => {
  if (!alertManager) {
    event.reply('alerts-export-error', { error: '告警数据库未初始化' });
    return;
  }

  try {
    const csvData = await alertManager.exportToCSV(options);
    const result = await dialog.showSaveDialog(mainWindow, {
      title: '导出告警历史',
      defaultPath: `alerts_report_${new Date().toISOString().slice(0, 10)}.csv`,
      filters: [{ name: 'CSV 文件', extensions: ['csv'] }]
    });

    if (result.canceled) return;

    fs.writeFileSync(result.filePath, csvData, 'utf-8');
    event.reply('alerts-export-success', { file: result.filePath });
  } catch (err) {
    event.reply('alerts-export-error', { error: err.message });
  }
});

ipcMain.on('acknowledge-alert', async (event, id) => {
  if (!alertManager) return;
  try {
    const alert = await alertManager.acknowledgeAlert(id);
    event.reply('alert-updated', alert);
  } catch (err) {
    console.error('确认告警失败:', err);
  }
});

ipcMain.on('delete-alerts', async (event, ids) => {
  if (!alertManager) return;
  try {
    const count = await alertManager.deleteAlerts(ids);
    event.reply('alerts-deleted', { count });
  } catch (err) {
    event.reply('alerts-delete-error', { error: err.message });
  }
});

ipcMain.on('clear-old-alerts', async (event, daysToKeep) => {
  if (!alertManager) return;
  try {
    const count = await alertManager.clearOldAlerts(daysToKeep);
    event.reply('old-alerts-cleared', { count });
  } catch (err) {
    event.reply('old-alerts-clear-error', { error: err.message });
  }
});

ipcMain.on('get-alert-overview', async (event) => {
  if (!alertManager) {
    event.reply('alert-overview', { total: 0, today: 0, critical: 0 });
    return;
  }
  try {
    const stats = await alertManager.getStatistics({
      startTime: new Date(new Date().setHours(0, 0, 0, 0)).toISOString()
    });
    const allStats = await alertManager.getStatistics({});
    event.reply('alert-overview', {
      total: allStats.total,
      today: stats.total,
      critical: allStats.criticalCount
    });
  } catch (err) {
    event.reply('alert-overview', { total: 0, today: 0, critical: 0 });
  }
});
