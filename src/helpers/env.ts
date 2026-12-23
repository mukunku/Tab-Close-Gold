import * as browser from "webextension-polyfill";

export enum RuntimeEnvironment {
    Unknown,
    Development,
    Production
}

export class Environment {
    private static getEnvironment(): RuntimeEnvironment {
        const webpackEnvironment: string = process.env.NODE_ENV || "";
        if (webpackEnvironment === "development") {
            return RuntimeEnvironment.Development;
        } else if (webpackEnvironment === "production") {
            return RuntimeEnvironment.Production;
        } else {
            return RuntimeEnvironment.Unknown;
        }
    }

    public static isProd(): boolean {
        return Environment.getEnvironment() === RuntimeEnvironment.Production;
    }

    public static isDev(): boolean {
        return Environment.getEnvironment() === RuntimeEnvironment.Development;
    }

    private static _isFirefox: boolean | null = null;

    public static isFirefox(): boolean {
        if (Environment._isFirefox === null) {
            //This lookup is fast but I wanted to cache it anyway to be extra safe
            Environment._isFirefox = !!browser.runtime.getManifest().browser_specific_settings?.gecko;
        }
        return Environment._isFirefox;
    }

    public static prefersDarkMode(): boolean {
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
}