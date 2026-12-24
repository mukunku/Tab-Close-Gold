import { Mutex } from "async-mutex";
import { Logger } from "./helpers/logger";
import { PeriodicSettingSyncer } from "./helpers/periodic-setting-syncer";
import { StorageApi } from "./storage/storage-api";
import { MatchBy, UrlPattern } from "./storage/url-pattern";
import * as browser from "webextension-polyfill";
import { PauseStateHandler } from "./helpers/pause-state-handler";

//Create pause state handler at the top level (not after an await) so its storage listener is guaranteed to be 
//registered before the browser delivers the event that woke up background.ts. This also starts loading the pause state right away.
const pauseState = PauseStateHandler.beginCreate();

//hydrate the caches to speed up tab inspections. Once these are set, inspectUrl() doesn't need to await anything.
let cachedLogger: Logger | undefined;
let cachedSettingSyncer: PeriodicSettingSyncer | undefined;
Logger.getInstance().then(async (logger) => {
	cachedLogger = logger;
	cachedSettingSyncer = await PeriodicSettingSyncer.getInstance(logger);
});

browser.tabs.onUpdated.addListener(async (tabId: number, changeInfo: browser.Tabs.OnUpdatedChangeInfoType, tab: browser.Tabs.Tab) => {
	await inspectUrl(tab, changeInfo);
});

const regexpCache = new Map<string, RegExp | null>(); //null = invalid regex
function containsString(input?: string, searchPattern?: string, isRegex?: boolean): boolean {
	if (!input || !searchPattern) {
		return false;
	}

	if (!isRegex) {
		return input.indexOf(searchPattern) >= 0;
	} else {
		let regex = regexpCache.get(searchPattern);
		if (regex === null) {
			return false; //invalid regex
		}

		if (regex === undefined) {
			try {
				regex = new RegExp(searchPattern);
			} catch (error: any) {
				//we shouldn't have invalid regexes since the ui validates them but just to be safe.
				regex = null;
				Logger.logError(`Skipping invalid regex pattern '${searchPattern}': ${error?.message || ""}`);
			}
			regexpCache.set(searchPattern, regex);
		}

		return !!regex && input.search(regex) >= 0;
	}
}

async function inspectUrl(tab: browser.Tabs.Tab, changeInfo: browser.Tabs.OnUpdatedChangeInfoType): Promise<void> {
	const tabId = tab && tab.id;
	const tabTitle = changeInfo && changeInfo.title;
	const tabUrl = changeInfo && changeInfo.url;

	try {
		//Make sure we have a url or title
		if ((!tabUrl && !tabTitle) || isNaN(tabId!)) {
			return;
		}

		//with great power comes great responsibility
		if (UrlPattern.isSystemTab(tabUrl ?? tab.url, tabTitle)) { //changeInfo.url is only set when the url changed, so use the tab's current url for title-only events
			Logger.logTrace(`Skipping system tab with url '${tabUrl}' and title '${tabTitle}'`);
			return;
		}

		//Await async initialization operations only if required to keep tab closure as fast as possible
		const logger = cachedLogger ?? await Logger.getInstance();
		if (!pauseState.isLoaded) {
			await pauseState.whenLoaded();
		}

		if (pauseState.isPaused()) {
			logger.logTrace(`Skipping checks for '${tabUrl}' and '${tabTitle}' because the extension is paused.`);
			return;
		}

		const periodicSettingSyncer = cachedSettingSyncer ?? await PeriodicSettingSyncer.getInstance(logger);
		let configs = periodicSettingSyncer.configs;
		for (var i = 0; i < configs.length; i++) {
			var config = configs[i];
			if (!config || !config.enabled || !config.pattern) {
				continue;
			}

			Logger.logTrace(`Checking '${tabUrl}' and '${tabTitle}' against pattern ${config.pattern} with ${MatchBy[config.matchBy]}`);

			//handle wild cards if necessary
			var isRegex = config.isRegex;
			var pattern = config.pattern;
			if (!isRegex && pattern.includes('*')) {
				// We escape all regex reserved chars except star '*'
				pattern = pattern
					.replace(/[.+?^${}()|[\]\\]/g, '\\$&')
					.replaceAll('*', '.*');
				isRegex = true;
			}

			let isHit = false;
			const matchBy = config.matchBy || MatchBy.Url;
			let matchedPattern: string = "";
			let matchedBy: string = "";
			if (tabUrl && (matchBy === MatchBy.Url || matchBy === MatchBy.Url_or_Title)) {
				if (!config.isRegex) {
					isHit = containsString(tabUrl.toLocaleLowerCase(), pattern.toLocaleLowerCase(), isRegex);
				} else {
					isHit = containsString(tabUrl, pattern, isRegex);
				}

				matchedPattern = tabUrl;
				matchedBy = "Url"
			}

			if (!isHit && tabTitle && (matchBy === MatchBy.Title || matchBy === MatchBy.Url_or_Title)) {
				if (!config.isRegex) {
					isHit = containsString(tabTitle.toLocaleLowerCase(), pattern.toLocaleLowerCase(), isRegex);
				} else {
					isHit = containsString(tabTitle, pattern, isRegex);
				}

				matchedPattern = tabTitle;
				matchedBy = "Title";
			}

			if (!isHit) {
				continue;
			}

			const saveHit = () => {
				config.hitCount++;
				config.lastHitOn = new Date();

				//We keep a rolling window of hits
				config.lastHits = config.lastHits || [];
				config.lastHits.push(matchedPattern.length > UrlPattern.MAX_LAST_HIT_LENGTH ? `${matchedPattern.substring(0, UrlPattern.MAX_LAST_HIT_LENGTH)}...` : matchedPattern);
				while (config.lastHits.length > UrlPattern.LAST_HIT_HISTORY_COUNT) {
					config.lastHits.shift();
				}

				//Tell the syncer there's new statistics to save
				periodicSettingSyncer.hasNewHits = true;
			}

			if (config.delayInMs > 0) {
				//The background worker is unloaded after ~30s of inactivity so wait a bit less to help guarantee the timeout is honored.
				let timeout = Math.min(config.delayInMs, UrlPattern.MAX_DELAY_IN_MILLISECONDS - 300);

				Logger.logDebug(`${matchedBy} '${matchedPattern}' matched pattern '${pattern}'. Scheduling tab to be closed in ${timeout}ms`);

				setTimeout(async () => {
					if (pauseState.isPaused()) {
						Logger.logTrace(`Skipping scheduled tab closing for ${matchedBy} '${matchedPattern}' because the extension was paused in the meantime.`);
						return;
					}

					await attemptTabClose(
						tabId!, periodicSettingSyncer.dontCloseLastTab, matchedBy, matchedPattern, pattern, saveHit,
						`Scheduled tab closing for ${matchedBy} '${matchedPattern}' that matched pattern '${pattern}' after ${timeout}ms`
					);
				}, timeout);
			} else { // close the tab immediately
				//A tab with an index greater than zero has at least one other tab in its window, so it can't be the last tab. Skip the slow tab count check in that case.
				//tab.index is from when the event fired, but only a few ms pass before we close the tab. The only way the other tabs disappear in that time
				//is if they're being auto-closed at the same moment too (e.g. a restored window where every tab is blocked). Checking the tab count
				//wouldn't prevent that either, because concurrent closes can all see the other tabs before any of them is removed.
				//Delayed closes can't rely on the tab index (the tab may have moved during the delay) so we don't short-circuit there like we do here.
				const dontCloseLastTab = periodicSettingSyncer.dontCloseLastTab && tab.index === 0;

				await attemptTabClose(
					tabId!, dontCloseLastTab, matchedBy, matchedPattern, pattern, saveHit,
					`${matchedBy} '${matchedPattern}' matched pattern '${pattern}'. Tab has been closed.`
				);
			}

			return; //we're done! 
		}

		if (tabUrl && tabTitle) {
			Logger.logDebug(`Url '${tabUrl}' with Title '${tabTitle}' did not match any patterns`);
		} else if (tabUrl) {
			Logger.logDebug(`Url '${tabUrl}' did not match any patterns`);
		} else if (tabTitle) {
			Logger.logDebug(`Title '${tabTitle}' did not match any patterns`);
		} else {
			Logger.logError(`No tab url or title was inspected. This should not normally happen`);
		}
	} catch (error: any) {
		const errorMessage = error?.message || "";
		Logger.logError(`Something went wrong while processing url '${tabUrl}' with title '${tabTitle}': ${errorMessage}`);
	}
}

async function attemptTabClose(
	tabId: number,
	dontCloseLastTab: boolean,
	matchedBy: string,
	matchedPattern: string,
	pattern: string,
	saveHit: () => void,
	successMessage: string
): Promise<void> {
	let wasClosed = false;
	try {
		wasClosed = await closeTheTab(tabId, dontCloseLastTab);
		if (wasClosed) {
			saveHit();
		}
	} catch (error: any) {
		if (IsTabDoesNotExistError(error)) {
			Logger.logTrace(`Tab ${tabId} was already closed for ${matchedBy} '${matchedPattern}' that matched pattern '${pattern}'`);
		} else {
			const errorMessage = error?.message || "";
			Logger.logError(`Something went wrong while closing tab ${tabId} for ${matchedBy} '${matchedPattern}' that matched pattern '${pattern}': ${errorMessage}`);
		}
	} finally {
		if (wasClosed) {
			Logger.logDebug(successMessage);
		}
	}
}

//Distinguishes "tab was already closed by another call" (expected, benign) from real failures
// E.g. Tab might not exist if it matched by both Url and Title since one will be faster to close the tab before the other
function IsTabDoesNotExistError(error: any): boolean {
	const errorMessage = error?.message || "";
	return errorMessage.startsWith("No tab with id:") /*Chrome*/ || errorMessage.startsWith("Invalid tab ID:") /*Firefox*/;
}

async function closeTheTab(tabId: number, dontCloseLastTab: boolean): Promise<boolean> {
	//We need exclusive access to tabs so hit statistics are accurate. This is because
	//we now allow matching by title and url so if both match that counts as two hits without locking.
	const release = await getTabLock(tabId).acquire();
	try {
		if (dontCloseLastTab) {
			//If the tab was already closed, tabs.remove() below throws and attemptTabClose() handles it.
			const tabs = await browser.tabs.query({ windowType: 'normal' });
			
			if (tabs.length === 1 && tabs[0].id === tabId) {
				Logger.logTrace(`Tab ${tabId} is the only tab open. Creating a blank tab before closing it.`);

				//lets open a blank tab before closing the last one
				await browser.tabs.create({ url: "about:blank" });
			}
		}

		//close first, ask questions later
		Logger.logTrace(`Closing tab ${tabId}`);
		await browser.tabs.remove(tabId);

		Logger.logTrace(`Tab ${tabId} closed successfully`);
		return true;
	} finally {
		release();
	}
}

const tabIdMutex = new Map<number, Mutex>(); //This gets periodically cleared as the background script goes inactive
function getTabLock(tabId: number): Mutex {
	//No await between get() and set() so concurrent callers always share the same Mutex
	let mutex = tabIdMutex.get(tabId);
	if (!mutex) {
		mutex = new Mutex();
		tabIdMutex.set(tabId, mutex);
	}
	return mutex;
}

browser.storage.onChanged.addListener(async (changes, namespace) => {
	if (namespace !== "sync" && namespace !== "local") {
		return;
	}

	try {
		let haveSavedConfigsChanged = false;
		for (let [key, { oldValue, newValue }] of Object.entries(changes)) {
			if (key === StorageApi.LAST_SAVE_DATE_KEY) {
				const logger = await Logger.getInstance();

				//User changed something on the options page. Tell the syncer to refresh configs.
				let periodicSettingSyncer = await PeriodicSettingSyncer.getInstance(logger);
				periodicSettingSyncer.hasNewConfigs = true;
			} else if (key === StorageApi.DONT_CLOSE_LAST_TAB_KEY) {
				const logger = await Logger.getInstance();
				let periodicSettingSyncer = await PeriodicSettingSyncer.getInstance(logger);
				periodicSettingSyncer.dontCloseLastTab = newValue !== false; //default to true when the key is removed (e.g. factory reset)
			}

			if (key?.startsWith("config-")) {
				haveSavedConfigsChanged = true;
			} else {
				Logger.logTrace(
					`Storage key "${key}" in namespace "${namespace}" changed. ` +
					`Old value was "${oldValue?.toString().substring(0, 20)}", new value is "${newValue?.toString().substring(0, 20)}".`
				);
			}
		}

		if (haveSavedConfigsChanged) {
			Logger.logTrace(`Configurations updated in "${namespace}"`);
		}

	} catch (error: any) {
		Logger.logError(`Error in browser.storage.onChanged.addListener: ${error.message}`);
	}
});

//Chrome only: fired when a tab is swapped for another one "due to prerendering or instant" (per Chrome's docs). 'Instant' is long gone
//and modern prerendering activates pages in the same tab, so this event is probably dead now. Kept just in case.
browser.tabs.onReplaced.addListener((addedTabId: number, removedTabId: number) => {
	//Wait a bit so tabs.get() can find the replacement tab, it may not be available right when this event fires
	setTimeout(async () => {
		try {
			let tab = await browser.tabs.get(addedTabId);
			await inspectUrl(tab, { url: tab.url, title: tab.title } as browser.Tabs.OnUpdatedChangeInfoType);
		} catch (error: any) {
			if (!IsTabDoesNotExistError(error)) {
				Logger.logError(`Error while inspecting replaced tab ${addedTabId}: ${error?.message || ""}`);
			}
		}
	}, 10);
});

//We only listen for the following events so switching tabs/windows wakes the background worker so PauseStateHandler can fix the icon after a pause ends.
//If the user stays on one page while the pause timer runs out, the icon may keep showing "paused" unfortunately due to the background worker going to sleep.
//Alternative without Alarm permissions is keeping the background worker awake the entire duration of the pause but I wasn't sure if that was a good idea or not. 
//Consider in the future: browser.runtime.getPlatformInfo() to keep all browsers awake during pauses.
browser.tabs.onActivated.addListener(() => { });
browser.windows.onFocusChanged.addListener(() => { }); //Only wakes the worker when switching between browser windows, not when returning from another app

//Note: We don't create a `onCreated` handler because only Chrome provides the url on that event via `tab.pendingUrl` and that is only set if the user ctrl/middle-click's links.
//And even in that rare edge case there was no noticeable difference than just relying on the `onUpdated` event.