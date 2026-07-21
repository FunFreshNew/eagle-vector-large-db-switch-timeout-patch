const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');

class PythonServer {

    serverProcess = null;
    startupPhase = null;
    isWindows = os.platform() === 'win32';
    pluginPath = null;
    errorCallbacks = [];

    constructor(config = {}) {
        // 接收外部配置
        this.port = config.port;
        this.host = config.host;
        this.baseUrl = config.baseUrl;    
    }

    // 設置插件路徑
    setPluginPath(path) {
        this.pluginPath = path;
    }

    // 註冊錯誤回調
    onError(callback) {
        this.errorCallbacks.push(callback);
    }

    // 觸發錯誤回調
    emitError(error) {
        this.errorCallbacks.forEach(cb => {
            try {
                cb(error);
            } catch (e) {
                logger.error('[Python Server] Error in error callback:', e);
            }
        });
    }

    // 檢查服務器是否已在運行
    async isServerRunning() {
        try {
            const response = await fetch(`${this.baseUrl}/health`, {
                signal: AbortSignal.timeout(3000) // 3秒超時
            });
            
            // 不僅檢查響應狀態，還要檢查響應內容
            if (response.ok) {
                try {
                    const data = await response.json();
                    // 確保返回的是預期的健康檢查響應
                    return data && data.status === 'healthy';
                } catch (jsonError) {
                    // 如果無法解析 JSON，說明不是我們的服務器
                    logger.warn('[Python Server] Health check returned non-JSON response');
                    return false;
                }
            }
            return false;
        } catch (error) {
            return false;
        }
    }

    // 獲取 Python 可執行文件路徑
    getPythonExecutable() {
        if (!this.pluginPath) {
            throw new Error('Plugin path not set. Call setPluginPath() first.');
        }
        const pythonPath = this.isWindows 
            ? path.join(this.pluginPath, 'python-env', 'python.exe')
            : path.join(this.pluginPath, 'python-env', 'bin', 'python');
        
        // 檢查 Python 可執行文件是否存在
        if (!fs.existsSync(pythonPath)) {
            throw new Error(`Python executable not found: ${pythonPath}`);
        }
        
        // 在 Unix-like 系統上確保有執行權限
        if (!this.isWindows) {
            this.ensureExecutablePermission(pythonPath);
        }
        
        return pythonPath;
    }

    // 確保文件有執行權限（Unix-like 系統）
    ensureExecutablePermission(filePath) {
        try {
            // 獲取當前權限
            const stats = fs.statSync(filePath);
            const currentMode = stats.mode;
            
            // 檢查是否已有執行權限（owner execute bit: 0o100）
            const hasExecutePermission = (currentMode & 0o100) !== 0;
            
            if (!hasExecutePermission) {
                // 添加執行權限（保留其他權限，只添加 owner execute）
                const newMode = currentMode | 0o100;
                fs.chmodSync(filePath, newMode);
                logger.info(`[Python Server] Added execute permission to: ${filePath}`);
            }
        } catch (error) {
            // 記錄錯誤但不中斷執行
            logger.warn(`[Python Server] Failed to set execute permission for ${filePath}: ${error.message}`);
        }
    }

    // 獲取 Python 腳本的完整路徑
    getPythonScriptPath(scriptName) {
        if (!this.pluginPath) {
            throw new Error('Plugin path not set. Call setPluginPath() first.');
        }
        return path.join(this.pluginPath, 'python', scriptName);
    }

    // 解析日誌
    parseAndHandleLog(line) {
        // 解析啟動階段標記
        const phaseMatch = line.match(/\[PHASE:(\w+)\]/);
        if (phaseMatch) {
            this.startupPhase = phaseMatch[1];
            return;
        }

        // 解析 Python 日誌格式
        if (line.includes('Uvicorn running on')) {
            logger.info('[Python Server] Server is ready!');
        } else if (line.includes('Application startup complete')) {
            logger.info('[Python Server] FastAPI application initialized');
        } else if (line.includes('ERROR:') || line.includes('CRITICAL:')) {
            this.emitError(new Error(`Server log error: ${line}`));
        }
    }

    // 判斷是否為真正的錯誤
    isActualError(line) {
        const warningPatterns = [
            /WARNING:/i,
            /DeprecationWarning:/i,
            /FutureWarning:/i,
            /UserWarning:/i,
            /Traceback \(most recent call last\):/i,
            /^\s*File "/,  // Python traceback 的文件行
            /^\s*from /,    // import 語句
            /^\s*import /   // import 語句
        ];
        
        return !warningPatterns.some(pattern => pattern.test(line));
    }

	/**
	 * 啟動 Python 服務器
	 * @param {Object} options - 啟動選項
	 * @param {string} [options.dbPath] - 資料庫路徑
	 * @param {string} [options.hibernationMode='3_minutes'] - 休眠模式設定
	 * @returns {Promise<void>}
	 */
    async start(options = {}) {
        const {
            dbPath = null,
            hibernationMode = '3_minutes',
            requestTimeout: _ignoredRequestTimeout = 10
        } = options;
        const requestTimeout = 300; // forced override — ignore whatever caller passes

        this.startupPhase = null;
        try {
            // 1. 檢查服務器狀態
            const serverRunning = await this.isServerRunning();
            if (serverRunning) {
                logger.info('[Python Server] Python server is already running, will be handled by Python process');
            }
            
            // 2. 獲取當前 Node.js 進程 PID（父進程）
            const parentPid = process.pid;
            logger.info(`[Python Server] Node.js process PID: ${parentPid}`);
            
            // 3. 獲取 Python 可執行文件和腳本路徑
            const pythonExe = this.getPythonExecutable();
            const scriptPath = this.getPythonScriptPath('server.py');
            logger.info(`[Python Server] Starting Python server`);
            logger.info(`[Python Server] Python executable: ${pythonExe}`);
            logger.info(`[Python Server] Script path: ${scriptPath}`);
            
            // 4. 準備啟動命令參數
            const args = [scriptPath, '--parent-pid', parentPid.toString()];
            
            // 5. 啟動服務器進程
            // Unix: detached=true 建立獨立進程組，方便 stop 時一次 kill 整棵進程樹
            this.serverProcess = spawn(pythonExe, args, {
                cwd: path.join(this.pluginPath, 'python'),
                detached: !this.isWindows,
                shell: false,
                encoding: 'utf8',  // 設置 spawn 進程的編碼
                env: {
                    ...process.env,
                    // 從 bat/sh 腳本中複製的環境變數
                    KMP_DUPLICATE_LIB_OK: 'TRUE',  // 解決 OpenMP 庫衝突
                    OMP_NUM_THREADS: '1',  // OpenMP 線程數
                    // 原有的環境變數
                    PARENT_PID: parentPid.toString(),  // 環境變數方式傳遞
                    PORT: this.port.toString(),  // 傳遞 port 配置
                    HOST: this.host,  // 傳遞 host 配置
                    HIBERNATION_MODE: hibernationMode,  // 傳遞休眠模式配置
                    REQUEST_TIMEOUT: requestTimeout.toString(),  // 傳遞請求超時配置
                    PYTHONUNBUFFERED: '1',  // 確保 Python 輸出無緩衝
                    PYTHONIOENCODING: 'utf-8',  // 設置 Python 輸出編碼為 UTF-8
                    PYTHONUTF8: '1',  // Python 3.7+ 強制使用 UTF-8
                    ...(dbPath ? { FAISS_DB_PATH: dbPath } : {})
                }
            });
            
            // 6. 處理進程輸出，支援多行日誌
            this.serverProcess.stdout.on('data', (data) => {
                // 安全處理編碼，避免 UTF-8 解碼錯誤
                let text;
                try {
                    text = data.toString('utf8');
                } catch (e) {
                    // 如果 UTF-8 解碼失敗，嘗試使用系統默認編碼
                    text = data.toString();
                }
                
                const lines = text.split(/\r?\n/);
                lines.forEach((line) => {
                    if (line.trim()) {
                        // Check if this line has file logging marker
                        if (line.includes('[LOG:FILE:')) {
                            logger.handlePythonLog(line);
                        } else {
                            // Normal output (don't write to file by default)
                            logger.info(`[Python Server] ${line}`, { writeToFile: false });
                        }
                        this.parseAndHandleLog(line);
                    }
                });
            });
            
            // 收集 stderr 輸出以便完整顯示錯誤
            let stderrBuffer = '';
            this.serverProcess.stderr.on('data', (data) => {
                // 安全處理編碼，避免 UTF-8 解碼錯誤
                let text;
                try {
                    text = data.toString('utf8');
                } catch (e) {
                    // 如果 UTF-8 解碼失敗，嘗試使用系統默認編碼
                    text = data.toString();
                }
                stderrBuffer += text;
                
                const lines = text.split(/\r?\n/);
                lines.forEach((line) => {
                    if (line.trim()) {
                        // Check if this line has file logging marker first
                        if (line.includes('[LOG:FILE:')) {
                            logger.handlePythonLog(line);
                        } else {
                            // 判斷是否為真正的錯誤
                            const isError = line.includes('ERROR:') || 
                                          line.includes('CRITICAL:') || 
                                          line.includes('Traceback') ||
                                          line.includes('Exception:') ||
                                          line.includes('File "') && line.includes('line');
                            
                            const isWarning = line.includes('WARNING:') || 
                                            line.includes('DeprecationWarning') ||
                                            line.includes('Failed to load GPU Faiss');
                            
                            if (isError) {
                                logger.error(`[Python Server Error] ${line}`);
                            } else if (isWarning) {
                                logger.warn(`[Python Server Warning] ${line}`);
                            } else {
                                // 所有其他輸出都視為正常日誌 (don't write to file by default)
                                logger.info(`[Python Server] ${line}`, { writeToFile: false });
                            }
                        }
                    }
                });
                
                // 檢查是否包含真正的錯誤（如 ModuleNotFoundError, ImportError 等）
                if (/Error:|Exception:|error:/i.test(text) && 
                    !/Warning:|DeprecationWarning:/i.test(text)) {
                    // 延遲一點發送錯誤，讓完整的 traceback 可以收集
                    setTimeout(() => {
                        if (stderrBuffer.includes('Error:') || stderrBuffer.includes('Exception:')) {
                            this.emitError(new Error(`Python server startup failed:\n${stderrBuffer}`));
                            stderrBuffer = ''; // 清空緩衝區
                        }
                    }, 500);
                }
            });
            
            // 7. 處理進程錯誤
            this.serverProcess.on('error', (error) => {
                logger.error('[Python Server] Failed to start Python server:', error);
                if (typeof eagle !== 'undefined' && eagle.log) {
                    eagle.log.error('Python process spawn failed: ' + (error.message || error));
                }
                this.serverProcess = null;
                this.emitError(error);
            });
            
            // 8. 處理進程退出
            this.serverProcess.on('exit', (code, signal) => {
                logger.info(`Python server exited with code ${code} and signal ${signal}`);
                if (code !== 0 && code !== null) {
                    if (typeof eagle !== 'undefined' && eagle.log) {
                        eagle.log.error('Python server crashed: exit code ' + code + (signal ? ', signal ' + signal : ''));
                    }
                    const error = new Error(`Python server exited with code ${code}`);
                    this.emitError(error);
                }
                this.serverProcess = null;
            });
            
            // 9. 等待服務器就緒
            logger.info(`[Python Server] Waiting for Python server to become healthy on port ${this.port}...`);
            await this.waitForHealthy(120000); // 120秒超時
            logger.info(`[Python Server] Python server started successfully on ${this.baseUrl}`);
            if (typeof eagle !== 'undefined' && eagle.log) {
                eagle.log.info('Python server started on port ' + this.port);
            }
            
        } catch (error) {
            logger.error('[Python Server] Error starting Python server:', error);
            this.emitError(error);
            throw error;
        }
	}
	// 關閉
	async stop() {
        
        try {
            // 1. 首先嘗試通過 API 優雅關閉服務器
            if (await this.isServerRunning()) {
                logger.info('[Python Server] Server is running, attempting graceful shutdown via API...');
                try {
                    const response = await fetch(`${this.baseUrl}/api/v1/admin/shutdown`, {
                        method: 'POST',
                        headers: {
                            'Content-Type': 'application/json'
                        },
                        signal: AbortSignal.timeout(5000) // 5秒超時
                    });
                    
                    if (response.ok) {
                        const result = await response.json();
                        logger.info(`[Python Server] ${result.message}`);
                        
                        // 等待服務器關閉
                        await new Promise(resolve => setTimeout(resolve, 2000));
                        
                        // 檢查服務器是否已經關閉
                        if (!await this.isServerRunning()) {
                            logger.info('[Python Server] Server gracefully shut down via API');
                            this.serverProcess = null;
                            return;
                        }
                    } else {
                        // 500 或其他非 200 錯誤，立即強制終止
                        logger.warn(`[Python Server] Shutdown API returned ${response.status}, force killing process...`);
                    }
                } catch (apiError) {
                    logger.warn('[Python Server] Failed to shutdown via API:', apiError.message);
                }
            }
            
            // 2. 如果 API 關閉失敗，使用進程終止方式
            if (this.serverProcess) {
                const pid = this.serverProcess.pid;
                logger.info(`[Python Server] Stopping server process PID: ${pid}`);
                
                // Windows: 使用 taskkill /T 終止整個進程樹
                // Unix: 使用負 PID 發送 SIGTERM 到整個進程組
                if (this.isWindows) {
                    spawn('taskkill', ['/pid', pid.toString(), '/f', '/t']);
                } else {
                    try {
                        process.kill(-pid, 'SIGTERM');
                    } catch (e) {
                        // 進程組可能已退出，回退到直接 kill
                        try { this.serverProcess.kill('SIGTERM'); } catch (_) {}
                    }
                }
                
                // 等待進程結束
                await new Promise((resolve) => {
                    let timeout;
                    const onExit = () => {
                        clearTimeout(timeout);
                        resolve();
                    };
                    
                    if (this.serverProcess) {
                        this.serverProcess.once('exit', onExit);
                    }
                    
                    // 3秒超時
                    timeout = setTimeout(() => {
                        logger.info('[Python Server] Server stop timeout, force killing...');
                        if (this.serverProcess) {
                            this.serverProcess.removeListener('exit', onExit);
                            if (this.isWindows) {
                                spawn('taskkill', ['/pid', pid.toString(), '/f', '/t']);
                            } else {
                                try {
                                    process.kill(-pid, 'SIGKILL');
                                } catch (_) {
                                    try { this.serverProcess.kill('SIGKILL'); } catch (_) {}
                                }
                            }
                        }
                        resolve();
                    }, 3000);
                });
                
                this.serverProcess = null;
                logger.info('[Python Server] Server process stopped');
            }
            
            // 3. 等待一下確保進程完全退出
            await new Promise(resolve => setTimeout(resolve, 1500));
            
            // 4. 等待一下確保端口完全釋放
            await new Promise(resolve => setTimeout(resolve, 1500));
            
        } catch (error) {
            logger.error('[Python Server] Error stopping Python server:', error);
            this.emitError(error);
        }
	}
	// 切換
    async switchDatabaseForce(databasePath) {
        try {
            // 先嘗試中斷所有正在進行的操作
            let hasActiveOperations = false;
            try {
                const abortResponse = await fetch(`${this.baseUrl}/api/v1/admin/abort-operations`, {
                    method: 'POST',
                    headers: {
                        'Content-Type': 'application/json'
                    }
                });
                
                if (abortResponse.ok) {
                    const abortResult = await abortResponse.json();
                    logger.info(`[Python Server] ${abortResult.message}`);
                    
                    // 檢查是否真的有操作被中斷
                    const match = abortResult.message.match(/aborted (\d+) active operations/);
                    if (match && parseInt(match[1]) > 0) {
                        hasActiveOperations = true;
                        // 有操作被中斷，等待一下
                        logger.info('[Python Server] 等待操作結束...');
                        await new Promise(resolve => setTimeout(resolve, 500));
                    }
                }
            } catch (abortError) {
                // 中斷操作失敗不應該阻止切換資料庫
                logger.warn('[Python Server] Failed to abort operations:', abortError);
            }
            
            // 然後切換資料庫
            const response = await fetch(`${this.baseUrl}/api/v1/admin/switch-db-path`, {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify({
                    new_path: databasePath,
                    force: true
                })
            });

            if (!response.ok) {
                const errorData = await response.json();
                const detail = errorData.detail;
                const message = typeof detail === 'string' ? detail : JSON.stringify(detail);
                throw new Error(`Failed to switch database: ${message || response.statusText}`);
            }

            const result = await response.json();
            return result;
        } catch (error) {
            logger.error('[Python Server] Error switching database:', error);
            throw error;
        }
	}
	// 取得狀態
	async getStatus(silent = false) {
        try {
            const response = await fetch(`${this.baseUrl}/health`);
            
            if (!response.ok) {
                throw new Error(`[Python Server] Health check failed: ${response.statusText}`);

            }

            const status = await response.json();
            return status;
        } catch (error) {
            if (!silent) {
                logger.error(`[Python Server] Error getting status:`, error);
            }
            throw error;
        }
	}
    // 等到 health 回傳 200
    async waitForHealthy(timeoutMs = 120000, retryInterval = 1000) {
        this.startupPhase = 'waiting_ready';
        const startTime = Date.now();
        let attemptCount = 0;
        let lastError = null;
        
        logger.info(`[Python Server] Waiting for Python server to become healthy (timeout: ${timeoutMs/1000}s)...`);

        
        while (Date.now() - startTime < timeoutMs) {
            attemptCount++;

            // 檢查進程是否已經退出（使用局部變數避免 race condition）
            const proc = this.serverProcess;
            if (!proc) {
                throw new Error('Python server process has exited unexpectedly');
            }
            if (proc.exitCode !== null) {
                throw new Error(`Python server process exited with code ${proc.exitCode}`);
            }

            try {
                const status = await this.getStatus(true); // silent mode
                if (status.status === 'healthy') {
                    this.startupPhase = null;
                    logger.info(`[Python Server] Server is healthy after ${attemptCount} attempts (${((Date.now() - startTime) / 1000).toFixed(1)}s)`);

                    return status;
                }
            } catch (error) {
                lastError = error;
                // 只在第一次或每10次嘗試時顯示訊息
                if (attemptCount === 1 || attemptCount % 10 === 0) {
                    logger.info(`[Python Server] Waiting for server... (attempt ${attemptCount})`);
                }
            }
            
            // 檢查是否還有時間進行下一次重試
            if (Date.now() - startTime + retryInterval < timeoutMs) {
                await new Promise(resolve => setTimeout(resolve, retryInterval));
            }
        }
        
        const elapsedTime = Date.now() - startTime;
        logger.error(`[Python Server] Server failed to become healthy after ${elapsedTime}ms (${attemptCount} attempts)`);
        if (typeof eagle !== 'undefined' && eagle.log) {
            eagle.log.error('Python server health timeout after ' + Math.round(elapsedTime / 1000) + 's');
        }

            logger.error(`[Python Server] Last error: ${lastError.message}`);
        throw new Error(`Server failed to become healthy after ${elapsedTime}ms (${attemptCount} attempts)`);
    }
}

module.exports = PythonServer;
