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

    public static isFirefox(): boolean {
        return !!browser.runtime.getManifest().browser_specific_settings?.gecko;
    }

    public static getExtensionName(): string {
        return browser.runtime.getManifest().name;
    }

    public static prefersDarkMode(): boolean {
        return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    }
}