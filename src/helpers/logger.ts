import { LocalStorageApi } from "../storage/storage-api.local";
import { SessionStorageApi } from "../storage/storage-api.session";
import { CircularLogBuffer } from "./circular-log-buffer";
import { Environment } from "./env";
import { Queue } from "./queue";

export class Logger {
    public static readonly KEEP_LAST_N_LOGS: number = 1200;
    private static readonly SESSION_LOGS_KEY: string = 'session-logs';
    private static readonly FLUSH_INTERVAL_MS: number = 2000;
    private static readonly SYNC_FAILURE_THRESHOLD: number = 5;
    private static readonly LOGS_PER_SYNC_BATCH_SIZE: number = 1000;

    private static instance: Logger;
    private storage: SessionStorageApi;
    private queue: Queue<LogRecord>;
    private intervalId: ReturnType<typeof setInterval>;
    private syncFailureCount: number = 0;
    private logBuffer: CircularLogBuffer<LogRecord> | null = null;
    public minLogLevel: LogLevel;
    public readonly readonly: boolean = false;

    private constructor(readonly: boolean) {
        this.readonly = readonly;
        this.queue = new Queue<LogRecord>();
        this.intervalId = 0 as unknown as ReturnType<typeof setInterval>
        this.storage = new SessionStorageApi(); //Store logs for only the current session

        if (readonly) {
            this.minLogLevel = LogLevel.None;
            return; //don't do anything else if readonly
        } else if (!Environment.isProd()) {
            this.minLogLevel = LogLevel.All;
        } else {
            this.minLogLevel = LogLevel.Debug | LogLevel.Warning | LogLevel.Error;
        }

        //Flush logs to storage regularly. The buffer only keeps the last KEEP_LAST_N_LOGS entries so old logs drop off on their own.
        this.intervalId = setInterval(() => this.flush(), Logger.FLUSH_INTERVAL_MS);

        //TODO: remove in a future version. Logs used to be kept in local storage, so delete what older versions left behind
        new LocalStorageApi().RemoveKey(Logger.SESSION_LOGS_KEY).catch((error: any) => console.error(error?.message));
    }

    public static async getInstance(): Promise<Logger> {
        //No await between the check and the assignment so concurrent callers always get the same instance
        if (!Logger.instance) {
            Logger.instance = new Logger(false);
        }
        return Logger.instance;
    }

    public static getLogsIterator(ascending: boolean): Promise<Generator<LogRecord, any, unknown>> {
        let readonlyLogger = new Logger(true);
        return readonlyLogger.getLogsIteratorImpl(ascending);
    }

    public async getLogsIteratorImpl(ascending: boolean): Promise<Generator<LogRecord, any, unknown>> {
        let logs = await this.getLogBuffer();
        let iterator = logs[Symbol.iterator](ascending);
        return iterator;
    }

    public logTrace(message: string): void {
        if ((this.minLogLevel & LogLevel.Trace) !== LogLevel.Trace) {
            return;
        }

        console.log(LogRecord.timestampMessage(message));
        this.log(message, LogLevel.Trace);
    }

    public static logTrace(message: string): void {
        Logger.getInstance().then((logger: Logger) => {
            logger.logTrace(message);
        });
    }

    public logDebug(message: string): void {
        if ((this.minLogLevel & LogLevel.Debug) !== LogLevel.Debug) {
            return;
        }

        console.log(LogRecord.timestampMessage(message))
        this.log(message, LogLevel.Debug);
    }

    public static logDebug(message: string): void {
        Logger.getInstance().then((logger: Logger) => {
            logger.logDebug(message);
        });
    }

    public logWarning(message: string): void {
        if ((this.minLogLevel & LogLevel.Warning) !== LogLevel.Warning) {
            return;
        }

        console.warn(LogRecord.timestampMessage(message));
        this.log(message, LogLevel.Warning);
    }

    public static logWarning(message: string): void {
        Logger.getInstance().then((logger: Logger) => {
            logger.logWarning(message);
        });
    }

    public logError(message: string): void {
        if ((this.minLogLevel & LogLevel.Error) !== LogLevel.Error) {
            return;
        }

        console.error(LogRecord.timestampMessage(message));
        this.log(message, LogLevel.Error);
    }

    public static logError(message: string): void {
        Logger.getInstance().then((logger: Logger) => {
            logger.logError(message);
        });
    }

    private log(message: string, logLevel: LogLevel) {
        let log = new LogRecord(message, logLevel);
        this.queue.enqueue(log);
    }

    private async flush(): Promise<void> {
        if (this.queue.isEmpty()) {
            return;
        }

        clearInterval(this.intervalId);

        try {
            try {
                let logs = await this.getLogBuffer();

                const hasFailedToSyncTooManyTimes = this.syncFailureCount >= Logger.SYNC_FAILURE_THRESHOLD;
                if (hasFailedToSyncTooManyTimes) {
                    logs = new CircularLogBuffer<LogRecord>(Math.max(Math.floor(logs.getBufferSize() / 2), 10));
                    this.logBuffer = logs; //replace the cached buffer with the smaller one
                }

                let counter = 0;
                while (!this.queue.isEmpty() && counter < Logger.LOGS_PER_SYNC_BATCH_SIZE) {
                    counter++;
                    let logRecord = this.queue.dequeue();
                    if (logRecord) {
                        logs.push(logRecord);
                    }
                }

                await this.saveLogBuffer();
                this.syncFailureCount = 0;
            } catch (error: any) {
                this.syncFailureCount++;
                console.error(error.message);
            }

            if (this.syncFailureCount > Logger.SYNC_FAILURE_THRESHOLD * 2) {
                //Try something drastic. Not sure if we'll ever get to this state but just want to be extra safe
                this.logBuffer = null;
                await this.storage.clearAllSettings();
                console.error("Tab Close Gold - Logging doesn't seem to be working correctly. Please try restarting your browser.");
            }
        } finally {
            this.intervalId = setInterval(() => this.flush(), Logger.FLUSH_INTERVAL_MS);
        }
    }

    private async getLogBuffer(): Promise<CircularLogBuffer<LogRecord>> {
        //We only ever have one Log writer: the background worker. To save on storage read time, we cache the log buffer in that case.
        //But for readonly cases (e.g. options.ts) we want to always read fresh from storage.
        if (this.logBuffer && !this.readonly) {
            return this.logBuffer;
        }

        let logs = await this.storage.GetByKey(Logger.SESSION_LOGS_KEY) as CircularLogBuffer<LogRecord>;

        if (!logs) {
            logs = new CircularLogBuffer<LogRecord>(Logger.KEEP_LAST_N_LOGS);
        }

        this.logBuffer = CircularLogBuffer.instantiate(logs);
        return this.logBuffer;
    }

    private async saveLogBuffer(): Promise<void> {
        if (!this.logBuffer) {
            throw new Error("Log buffer was not loaded"); //can't happen: flush() always calls getLogBuffer() first
        }
        await this.storage.SetByKey(Logger.SESSION_LOGS_KEY, this.logBuffer);
    }
}

export class LogRecord {
    private static readonly MAX_MESSAGE_LENGTH = 500; //For safety

    public readonly message: string;
    public readonly type: LogLevel;
    public readonly date: number;

    constructor(message: string, type: LogLevel) {
        message = message || '~';
        this.message = message.length > LogRecord.MAX_MESSAGE_LENGTH ? `${message.substring(0, LogRecord.MAX_MESSAGE_LENGTH)}...` : message;
        this.type = type || LogLevel.Trace;
        this.date = new Date().getTime();
    }

    public renderHtml() {
        let boldify = (input: string) => `<b>${input}</b>`;

        const message = LogRecord.makeSafe(this.message);
        if (this.type === LogLevel.Debug) {
            return `<p class="debug-log">${LogRecord.timestampMessage(`[DEBUG] ${message}`, new Date(this.date), boldify)}</p>`;
        } else if (this.type === LogLevel.Warning) {
            return `<p class="warning-log">${LogRecord.timestampMessage(`[WARN ] ${message}`, new Date(this.date), boldify)}</p>`;
        } else if (this.type === LogLevel.Error) {
            return `<p class="error-log">${LogRecord.timestampMessage(`[ERROR] ${message}`, new Date(this.date), boldify)}</p>`;
        } else {
            return `<p class="trace-log">${LogRecord.timestampMessage(`[TRACE] ${message}`, new Date(this.date), boldify)}</p>`;
        }
    }

    public static timestampMessage(message: string, date?: Date, timestampFormatter?: (timestamp: string) => string): string {
        let timezoneOffset = (date || new Date()).getTimezoneOffset() * 60000; //offset in milliseconds
        let localISOTime = (new Date((date?.valueOf() || Date.now()) - timezoneOffset))
            .toISOString().slice(0, -1).replace("T", " ");

        const timestamp = timestampFormatter ? timestampFormatter(`[${localISOTime}]`) : `[${localISOTime}] `;
        return timestamp + " " + message;
    }

    public static instantiate(deserializedObject: LogRecord): LogRecord {
        if (!deserializedObject) {
            return deserializedObject;
        }

        //we need to do this so the object has its functions attached
        return Object.assign(new LogRecord('', LogLevel.Trace), deserializedObject);
    }

    private static makeSafe(message: string): string {
        return message.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
    }
}

export enum LogLevel {
    None = 0,
    Trace = 1 << 0,
    Debug = 1 << 1,
    Warning = 1 << 2,
    Error = 1 << 3,
    All = ~(~0 << 4)
}