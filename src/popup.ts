import { Environment } from "./helpers/env";
import { StorageApiFactory } from "./storage/storage-api-factory";
import { MatchBy, UrlPattern } from "./storage/url-pattern";
import * as browser from "webextension-polyfill";
import { PauseStateHandler } from "./helpers/pause-state-handler";

export class PopupJS {
    private pauseStateHandler: PauseStateHandler | null = null;

    private $blacklistButton = $('#blacklist');
    private $optionsButton = $('#options');
    private $body = $('body');
    private $pauseButton = $('#pause');
    private $pausedIcon = $('#paused-icon');
    private $enabledIcon = $('#enabled-icon');

    public async init(): Promise<void> {
        this.$body.toggleClass('firefox', Environment.isFirefox()); //for Firefox-only styles in popup.html
        this.$blacklistButton.on('click', async () => {
            let tabs = await browser.tabs.query({ active: true, currentWindow: true });
            if (tabs && tabs[0]) {
                let currentTab = tabs[0];

                if (Environment.isFirefox()) {
                    //HACK: the prompt doesn't fit into the popup in firefox so we need to resize the popup...
                    this.$body.height(this.$body.height()! + 100);
                    this.$body.width(this.$body.width()! + 240);
                }

                if (UrlPattern.isSystemTab(currentTab.url!, null)) {
                    alert("Can't blacklist this page");
                    await PopupJS.closePopup(currentTab.windowId);
                    return;
                }

                var keepRunning = true;
                while (keepRunning) {
                    //Don't try guess domains for whitelisted system tabs as they will be incorrect
                    const suggestion = UrlPattern.WHITELISTED_SYSTEM_URLS.find(page => currentTab.url!.startsWith(page))
                        ?? PopupJS.domain_from_url(currentTab.url!);
                    var url = prompt("Confirm blacklist url", suggestion || '');
                    if (url !== null) { //null => user hit cancel
                        if (url.trim()) {
                            if (url.length > 3) {
                                await this.saveNewUrlToStorage(url, currentTab.id!, currentTab.url!);
                                keepRunning = false;
                            } else {
                                alert("Please enter at least 4 characters");
                            }
                        } else {
                            alert("Please enter a value.");
                        }
                    } else {
                        keepRunning = false;
                    }
                }
                await PopupJS.closePopup(currentTab.windowId);
            }
        });

        this.$optionsButton.on('click', async () => {
            await browser.runtime.openOptionsPage();
            window.close();
        });
        
        //Render pause state before initializing the pauseStateHandler to prevent flicker
        if (document.location.href.endsWith("paused")) {
            this.renderPause();
        }

        this.pauseStateHandler = PauseStateHandler.beginCreate();
        await this.pauseStateHandler.whenLoaded();
        this.renderPauseTimeLeft();

        this.$pauseButton.on('click', async () => {
            if (!this.pauseStateHandler?.isPaused()) {
                await this.pauseExtension();
            } else {
                await this.enableExtension();
            }
        });

        //Configure a countdown to show pause duration
        setInterval(async () => {
            this.renderPauseTimeLeft();
        }, 999);
    }

    private static async closePopup(windowId: number | undefined): Promise<void> {
        if (windowId && !Environment.isFirefox()) {
            //On Windows, closing Chrome's popup after a native dialog (alert/prompt) can bring another app's window to the front.
            //Focusing the browser window first keeps it in front.
            await browser.windows.update(windowId, { focused: true });
        }
        window.close();
    }

    private static domain_from_url(url: string): string | null {
        //Only drop "www." and suggest the rest of the hostname.
        try {
            return new URL(url).hostname.replace(/^www\./, '') || null;
        } catch {
            return null;
        }
    }

    private async saveNewUrlToStorage(url: string, tabId: number, fullUrl: string): Promise<void> {
        let storageApi = await StorageApiFactory.getStorageApi();
        let configs = await storageApi.getSettings();
        var alreadyExists = false;
        for (var i = 0; i < configs.length; i++) {
            var config = configs[i];
            if (config.pattern === url.trim() && config.isRegex === false) {
                alreadyExists = true;
                break;
            }
        }

        if (!alreadyExists) {
            let newConfig = new UrlPattern(url, false, MatchBy.Url);
            newConfig.lastHits.push(fullUrl);
            newConfig.hitCount = 1;
            newConfig.lastHitOn = new Date();

            configs.push(newConfig);
            try {
                await storageApi.saveSettings(configs, true);
            } catch (error: any) {
                alert(`Could not save the url.\n${error?.message || ""}`);
                return; //leave the tab open since the url wasn't saved
            }

            let tabs = await browser.tabs.query({ windowType: 'normal' });
            if (tabs.length === 1) {
                //If this is the only tab, lets not close the tab in order to prevent an infinite loop which can happen in rare cases
                await browser.tabs.update(tabId, { url: "about:blank" })
            } else {
                await browser.tabs.remove(tabId);
            }
        } else {
            alert("Url already exists");
        }
    }

    private async enableExtension() {
        this.renderEnabled();
        await this.pauseStateHandler?.unPauseExtension();
    }

    private renderEnabled() {
        const childElems = this.$pauseButton.children();
        this.$pauseButton.text("Enabled");

        this.$pausedIcon.hide();
        this.$enabledIcon.show();

        this.$pauseButton.append(childElems);
    }

    private async pauseExtension() {
        this.renderPause(PopupJS.formatTimeLeft(PauseStateHandler.PAUSE_DURATION_MS));

        //Set storage after rendering for responsiveness
        await this.pauseStateHandler?.pauseExtension();
    }

    private renderPause(timeLeft: string | null = null) {
        const childElems = this.$pauseButton.children();

        if (timeLeft) {
            this.$pauseButton.text(`Paused for ${timeLeft}`);
        } else {
            this.$pauseButton.text(`Paused`);
        }

        this.$pausedIcon.show();
        this.$enabledIcon.hide();

        this.$pauseButton.append(childElems);
    }

    private renderPauseTimeLeft() {
        const pauseTimeLeftMS = this.pauseStateHandler?.getPauseTimeLeftMs();
        if (pauseTimeLeftMS && pauseTimeLeftMS > 0) {
            this.renderPause(PopupJS.formatTimeLeft(pauseTimeLeftMS));
        } else {
            //Just show it. PauseStateHandler resets the icon and clears the stored pause flag when a pause expires.
            this.renderEnabled();
        }
    }

    //Formats milliseconds as mm:ss, e.g. 05:00
    private static formatTimeLeft(timeLeftMs: number): string {
        const secondsLeft = Math.round(timeLeftMs / 1000);
        const minutesLeft = Math.floor(secondsLeft / 60);
        const secondsRemainder = secondsLeft % 60;
        return `${minutesLeft.toString().padStart(2, "0")}:${secondsRemainder.toString().padStart(2, "0")}`;
    }
}

(function () {
    new PopupJS().init();
})()