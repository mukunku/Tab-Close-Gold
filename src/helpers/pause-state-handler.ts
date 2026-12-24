import { StorageApi } from "../storage/storage-api";
import { LocalStorageApi } from "../storage/storage-api.local";
import * as browser from "webextension-polyfill";
import { Environment } from "./env";

//Single owner of the extension's pause state and the toolbar icon that reflects it.
//Each instance keeps itself up to date through storage.onChanged, so pausing/resuming from any page
//(or the pause expiring) is reflected everywhere without re-reading storage.
//NOTE: Don't use Logger in here. This class also runs in the popup, and only the background may write logs.
export class PauseStateHandler {
    private static readonly PAUSE_DURATION_MINUTES = 5;
    public static readonly PAUSE_DURATION_MS = PauseStateHandler.PAUSE_DURATION_MINUTES * 60 * 1000;

    private readonly localStorageApi: LocalStorageApi = new LocalStorageApi();
    private readonly loaded: Promise<void>;
    private extensionPausedUntilTime: number | null = null; //kept even after it expires so refresh() can clean it up
    private changedWhileLoading = false;
    private pauseEndTimerId: ReturnType<typeof setTimeout> | undefined;
    private _isLoaded = false;

    private constructor() {
        //Registered synchronously (before any await) so the background doesn't miss the change event that woke it up
        browser.storage.onChanged.addListener((changes, areaName) => {
            if (areaName === "local" && StorageApi.EXTENSION_PAUSED_UNTIL_KEY in changes) {
                this.changedWhileLoading = true;
                this.extensionPausedUntilTime = PauseStateHandler.parsePausedUntil(changes[StorageApi.EXTENSION_PAUSED_UNTIL_KEY].newValue);
                this.refresh();
            }
        });

        this.loaded = this.load();
    }

    //Returns immediately and starts loading the pause state. Until that finishes, isPaused() returns false
    //even if the extension is paused, so check isLoaded or await whenLoaded() before relying on it.
    public static beginCreate(): PauseStateHandler {
        return new PauseStateHandler();
    }

    public get isLoaded(): boolean {
        return this._isLoaded;
    }

    public whenLoaded(): Promise<void> {
        return this.loaded;
    }

    public isPaused(): boolean {
        return this.getPauseTimeLeftMs() !== null;
    }

    //Returns the remaining pause time in milliseconds, or null if not paused
    public getPauseTimeLeftMs(): number | null {
        if (this.extensionPausedUntilTime === null) {
            return null;
        }

        const timeLeftMs = this.extensionPausedUntilTime - Date.now();

        const isValidPause = timeLeftMs > 0 && timeLeftMs <= PauseStateHandler.PAUSE_DURATION_MS;
        return isValidPause ? timeLeftMs : null;
    }

    public async pauseExtension(): Promise<void> {
        const pausedUntil = Date.now() + PauseStateHandler.PAUSE_DURATION_MS;
        await this.localStorageApi.SetByKey(StorageApi.EXTENSION_PAUSED_UNTIL_KEY, pausedUntil);
        this.extensionPausedUntilTime = pausedUntil;
        this.refresh();
    }

    public async unPauseExtension(): Promise<void> {
        await this.localStorageApi.RemoveKey(StorageApi.EXTENSION_PAUSED_UNTIL_KEY);
        this.extensionPausedUntilTime = null;
        this.refresh();
    }

    private async load(): Promise<void> {
        try {
            const pausedUntil = await this.localStorageApi.GetByKey(StorageApi.EXTENSION_PAUSED_UNTIL_KEY);

            //A change event that arrived while we were reading is newer than what we just read
            if (!this.changedWhileLoading) {
                this.extensionPausedUntilTime = PauseStateHandler.parsePausedUntil(pausedUntil);
            }
        } catch (error: any) {
            console.error(`Couldn't load the pause state: ${error?.message || "unknown error"}`);
        } finally {
            this._isLoaded = true;
        }

        //E.g. the browser was restarted while paused, or the pause expired while the background was unloaded
        this.refresh();
    }

    //Makes the icon match the pause state, schedules a re-check for when the pause ends, and clears an expired or invalid pause
    private refresh(): void {
        clearTimeout(this.pauseEndTimerId);
        this.pauseEndTimerId = undefined;

        const timeLeftMs = this.getPauseTimeLeftMs();
        if (timeLeftMs !== null) {
            this.setIconDisabled();

            //A pending timer doesn't keep the background alive, so this only fires if the background is still loaded
            //when the pause ends. Otherwise load() takes care of it the next time the background wakes up.
            this.pauseEndTimerId = setTimeout(() => this.refresh(), timeLeftMs);
        } else {
            this.setIconEnabled();

            if (this.extensionPausedUntilTime !== null) {
                //The pause has expired (or was invalid)
                this.extensionPausedUntilTime = null;
                this.localStorageApi.RemoveKey(StorageApi.EXTENSION_PAUSED_UNTIL_KEY).catch((error: any) => {
                    console.error(`Couldn't clear the expired pause: ${error?.message || ""}`);
                });
            }
        }
    }

    private static parsePausedUntil(value: unknown): number | null {
        return typeof value === "number" && !isNaN(value) ? value : null;
    }

    private setIconEnabled(): void {
        browser.action.setIcon({ path: { "32": "./icons/icon32.png", "128": "./icons/icon128.png" } } as browser.Action.SetIconDetailsType);
        browser.action.setPopup({ popup: "./popup.html" } as browser.Action.SetPopupDetailsType);
        browser.action.setTitle({ title: Environment.getExtensionName() });
    }

    private setIconDisabled(): void {
        browser.action.setIcon({ path: { "32": "./icons/icon32-disabled.png", "128": "./icons/icon128-disabled.png" } } as browser.Action.SetIconDetailsType);
        browser.action.setPopup({ popup: "./popup.html?paused" } as browser.Action.SetPopupDetailsType);
        browser.action.setTitle({ title: `${Environment.getExtensionName()} - Paused` });
    }
}
