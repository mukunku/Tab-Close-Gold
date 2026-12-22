import { StorageApi } from "./storage/storage-api";
import { ChromeStorageType } from "./storage/chrome-storage-types";
import { StorageApiFactory } from "./storage/storage-api-factory";
import { MatchBy, UrlPattern } from "./storage/url-pattern";
import 'slickgrid';

//Following dependencies are needed for Slickgrid to work (webpack will bundle all of them into 'options.bundle.js')
import 'slickgrid/lib/jquery.event.drag-2.3.0';
import 'slickgrid/slick.formatters';
import 'slickgrid/slick.editors';
import 'slickgrid/slick.grid';

import { LogLevel, LogRecord, Logger } from "./helpers/logger";
import { ModalWindow } from "./helpers/modal-window";
import { Environment } from "./helpers/env";
import { SessionStorageApi } from "./storage/storage-api.session";
import { CheckboxOption, ContextMenu, DropdownOption, LinkButton } from "./helpers/context-menu";
import * as browser from "webextension-polyfill";
import { LocalStorageApi } from "./storage/storage-api.local";

export class OptionsJS {
    private static readonly columns = [
        {
            name: "Enabled",
            field: "enabled",
            id: "enabled",
            sortable: true,
            resizable: false,
            cannotTriggerInsert: true,
            formatter: Slick.Formatters.Checkmark,
            editor: Slick.Editors.Checkbox,
            cssClass: "center-text",
            width: 60
        },
        {
            name: "Search Pattern",
            field: "pattern",
            id: "pattern",
            sortable: true,
            resizable: true,
            cannotTriggerInsert: false,
            editor: Slick.Editors.Text,
            cssClass: "search-pattern-cell",
            formatter: (row: number, cell: number, value: any, columndef: any, datacontext: any) => {
                const urlPattern = datacontext as UrlPattern;
                const $html = $(`<div><span>${value}</span></div>`);

                if (urlPattern.isRegex) {
                    $html.prepend(`<img title="Regex" class="float-right option-icon" src="./images/regex_12x12.png"
                        style="padding: 3px; opacity: 70%;">`);
                }

                if (urlPattern.matchBy === MatchBy.Title || urlPattern.matchBy === MatchBy.Url_or_Title) {
                    $html.prepend(`<img title="Match by Title" class="float-right option-icon" src="./images/title_12x12.png"
                        style="padding: 3px; opacity: 70%;">`);
                }

                if (urlPattern.matchBy === MatchBy.Url || urlPattern.matchBy === MatchBy.Url_or_Title) {
                    $html.prepend(`<img title="Match by Url" class="float-right option-icon" src="./images/link_12x12.png"
                        style="padding: 3px;">`);
                }

                //HACK: Make the row being edited via context menu show the search pattern icons 
                if (row === OptionsJS.contextMenuOpenForRow) {
                    $html.children('img').addClass('d-block');
                }

                return $html.html();
            }
        },
        {
            name: "Delay",
            field: "delayInMs",
            id: "delayInMs",
            sortable: false,
            resizable: false,
            formatter: (row: any, cell: any, value: any, columndef: any, datacontext: any) => {
                if (!value || value <= 0) {
                    return `<img class="pointer" src="./images/stopwatch-inactive.png" alt="No delay">`;
                } else {
                    return `<img class="pointer" src="./images/stopwatch-active.png" alt="${value} millisecond delay" title="${value}ms">`;
                }
            },
            cannotTriggerInsert: true,
            focusable: false,
            cssClass: "center-text",
            width: 60
        },
        {
            name: "Hit Count",
            field: "hitCount",
            id: "hitCount",
            sortable: true,
            resizable: false,
            cannotTriggerInsert: true,
            cssClass: "center-text",
            focusable: false,
            width: 70
        },
        {
            name: "Last Hit On",
            field: "lastHitOn",
            id: "lastHitOn",
            sortable: true,
            resizable: false,
            formatter: (row: any, cell: any, value: any, columndef: any, datacontext: any) => {
                if (!value) {
                    return "";
                } else {
                    try {
                        return new Date(value).toLocaleString();
                    } catch {
                        return value;
                    }
                }
            },
            cannotTriggerInsert: true,
            focusable: false,
            cssClass: "center-text",
            width: 150
        },
        {
            name: "Settings",
            field: "settings",
            id: "settings",
            sortable: false,
            resizable: false,
            formatter: (row: any, cell: any, value: any, columndef: any, datacontext: any) => {
                return '<img class="pointer" src="./images/gear-icon.png">';
            },
            cannotTriggerInsert: true,
            focusable: false,
            cssClass: "center-text",
            width: 60
        }
    ];

    private static readonly options = {
        enableCellNavigation: true,
        enableColumnReorder: false,
        editable: true,
        enableAddRow: true,
        forceFitColumns: true,
        autoEdit: true //requires double click to edit if false
    };

    private readonly $storageDropdown = $('#storage-dropdown');
    private readonly $configFooter = $('#configFooter');
    private readonly $exportConfigButton = $('#exportConfig');
    private readonly $importConfigButton = $('#importConfig');
    private readonly $configTextArea = $('#configTextArea');
    private readonly $systemSettingsButton = $('#system-settings-button');
    private slickgrid: Slick.Grid<UrlPattern> | null = null;
    private static contextMenuOpenForRow: number = -1;

    private useDarkMode: boolean | null = null;
    private useLightMode: boolean | null = null;

    public async init(): Promise<void> {
        (new LocalStorageApi()).GetByKey(StorageApi.USER_PREFERRED_THEME_KEY).then((theme: unknown) => {
            if (theme === "dark") {
                this.useDarkMode = true;
                this.useLightMode = false;
            } else if (theme === "light") {
                this.useDarkMode = false;
                this.useLightMode = true;
            } else {
                this.useDarkMode = false;
                this.useLightMode = false;
            }

            this.setTheme();
        });

        //Update storage dropdown
        let storageType = await StorageApi.getUserStorageType();
        let storageTypeString: string = ChromeStorageType[storageType];
        this.$storageDropdown.val(storageTypeString);

        //Update storage usage
        await this.updateStorageUsageProgressBar(storageType);

        //Fetch data to populate the slickgrid
        let urlPatterns: UrlPattern[] = await (await StorageApiFactory.getStorageApi()).getSettings();

        //sort by Last Hit On desc
        urlPatterns = urlPatterns.sort((pattern1, pattern2) => {
            const lastHit1 = pattern1.lastHitOn || '1970-01-01T00:00:00.000Z';
            const lastHit2 = pattern2.lastHitOn || '1970-01-01T00:00:00.000Z';

            //For some reason 'lastHitOn' is string in our storage. TODO: Need to investigate but seems to be working
            let result = lastHit2.toString().localeCompare(lastHit1.toString() || '') //lastHitOn desc
            return result!;
        });

        this.populateGrid("#main-grid", urlPatterns, OptionsJS.columns, OptionsJS.options);

        //Tell slick grid the data is sorted (doesn't actually trigger sort)
        this.slickgrid?.setSortColumns([
            { columnId: 'lastHitOn', sortAsc: false }
        ]);

        this.attachEvents();
    }

    private setTheme() {
        if (!this.useDarkMode && !this.useLightMode) {
            //Let the system default take over
            return;
        }

        //Find our stylesheet
        let styleSheet: CSSStyleSheet | null = null;
        for (let i = 0; i < document.styleSheets.length; i++) {
            if (document.styleSheets[i].href?.endsWith("options.css")) {
                styleSheet = document.styleSheets[i];
                break;
            }
        }

        if (!styleSheet) {
            return;
        }

        //Forcefully set the theme
        for (let i = 0; i < styleSheet.cssRules.length; i++) {
            const rule = document.styleSheets[0].cssRules[i] as CSSRule;
            if (Object.prototype.toString.call(rule) === "[object CSSStyleRule]") {
                const styleRule = rule as CSSStyleRule;
                if (styleRule.style.colorScheme == "light dark") {
                    if (this.useDarkMode) {
                        styleRule.style.colorScheme = "dark";
                    } else {
                        styleRule.style.colorScheme = "light";
                    }
                }
            } else if (Object.prototype.toString.call(rule) === "[object CSSMediaRule]") {
                const mediaRule = rule as CSSMediaRule;
                if (mediaRule.conditionText === "(prefers-color-scheme: dark)" && this.useLightMode) {
                    styleSheet.deleteRule(i);
                }
            }
        }
    }

    private attachEvents(): void {
        this.$storageDropdown.on('change', async () => {
            let selectedValue = <string>this.$storageDropdown.val();
            let selectedStorageType = ChromeStorageType[selectedValue as keyof typeof ChromeStorageType];
            let currentStorageApi = await StorageApiFactory.getStorageApi();
            let desiredStorageApi = await StorageApiFactory.getStorageApi(selectedStorageType);

            if (currentStorageApi.storageType === desiredStorageApi.storageType) {
                return;
            }

            await currentStorageApi.changeUserStorageType(desiredStorageApi);
            this.updateStorageUsageProgressBar(selectedStorageType);
        });

        this.$exportConfigButton.on('click', () => {
            try {
                let exportConfig = this.slickgrid?.getData() as UrlPattern[];
                let output = new Array(exportConfig.length);
                for (var i = 0; i < exportConfig.length; i++) {
                    output[i] = {
                        pattern: exportConfig[i].pattern
                    };

                    if (exportConfig[i].delayInMs > 0) {
                        output[i].delayInMs = exportConfig[i].delayInMs;
                    }

                    if (!exportConfig[i].enabled) {
                        output[i].enabled = false;
                    }

                    if (exportConfig[i].isRegex) {
                        output[i].isRegex = true;
                    }

                    if (exportConfig[i].matchBy != MatchBy.Url) {
                        output[i].matchBy = MatchBy[exportConfig[i].matchBy];
                    }
                }
                this.$configTextArea.val(JSON.stringify(output));
            } catch (error: any) {
                const errorMessage = `Something went wrong
${error.message}`;
                console.error(errorMessage);
                alert(errorMessage);
            }
        });

        this.$importConfigButton.on('click', async () => {
            try {
                if (!this.slickgrid || !this.slickgrid.render) {
                    return; //Is this check still needed?
                }

                const jsonToImport = this.$configTextArea.val() as string;
                if (!jsonToImport) {
                    return;
                }

                var importConfig: any[] = JSON.parse(jsonToImport);
                let existingConfigs: UrlPattern[] = this.slickgrid.getData();
                let importedCount = 0;
                let skippedCount = 0;
                for (let i = 0; i < importConfig.length; i++) {
                    const config = importConfig[i];

                    let isValidPattern = !!(config && config.pattern && config.pattern.trim());
                    if (isValidPattern && config.isRegex) {
                        try {
                            new RegExp(config.pattern.trim());
                        } catch {
                            isValidPattern = false;
                        }
                    }

                    if (!isValidPattern) {
                        skippedCount++;
                        continue;
                    }

                    let urlPattern = new UrlPattern(config.pattern,
                        !!config.isRegex, 
                        OptionsJS.parseMatchBy(config.matchBy));

                    urlPattern.enabled = config.enabled === false ? false : true;
                    urlPattern.delayInMs = Math.min(UrlPattern.MAX_DELAY_IN_MILLISECONDS, config.delayInMs || 0);

                    //only add the pattern if it doesn't already exist.
                    if (existingConfigs.filter(ec => ec.pattern === urlPattern.pattern
                        && ec.isRegex === urlPattern.isRegex 
                        && ec.matchBy === urlPattern.matchBy).length === 0) {
                        existingConfigs.push(urlPattern);
                        importedCount++;
                    }
                }

                this.slickgrid.setData(existingConfigs, false);
                this.slickgrid.invalidateAllRows();
                this.slickgrid.render();

                if (importedCount > 0) {
                    await this.saveSettings();
                }

                let message = `${importedCount} new record${importedCount === 1 ? '' : 's'} imported`;
                if (skippedCount > 0) {
                    message += `\nSkipped ${skippedCount} invalid search pattern${skippedCount === 1 ? '' : 's'}`;
                }
                alert(message);
            }
            catch (error: any) {
                const errorMessage = `Config was not in the correct format. Import failed!
${error.message}`;
                console.error(errorMessage);
                alert(errorMessage);
            }
        });

        this.$systemSettingsButton.on('click', async (event) => {
            try {
                const storageApi = await StorageApiFactory.getStorageApi();

                let menu: ContextMenu | null = null;

                let dontCloseLastTabSetting = await storageApi.GetByKey(StorageApi.DONT_CLOSE_LAST_TAB_KEY) as boolean;
                if (dontCloseLastTabSetting || dontCloseLastTabSetting == null || dontCloseLastTabSetting == undefined) {
                    dontCloseLastTabSetting = true;
                }
                const closeLastTabCheckbox = new CheckboxOption("Prevent browser shutdown on last tab close", dontCloseLastTabSetting,
                    async (checked: boolean) => {
                        storageApi.SetByKey(StorageApi.DONT_CLOSE_LAST_TAB_KEY, checked);
                    });

                const showLogsButton = new LinkButton("Extension logs", async () => {
                    let modal: ModalWindow | null = null;

                    function renderLogs(iterator: Generator<LogRecord>, take: number, minLogLevel: LogLevel): boolean {
                        if (isNaN(take) || take <= 0) {
                            throw new Error(`'take' must be a positive number`);
                        }

                        let logRecords: LogRecord[] = [];
                        let iteration: IteratorResult<LogRecord, any> | null = null;
                        while (take > 0 && (iteration = iterator.next()) && !iteration.done) {
                            let logRecord = LogRecord.instantiate(iteration.value);

                            if (logRecord.type < minLogLevel) {
                                continue;
                            }

                            logRecords.push(logRecord);
                            take--;
                        }

                        //Data isn't exactly chronologically sorted due to race conditions. So we sort it here.
                        logRecords = logRecords.sort( //desc
                            (a: LogRecord, b: LogRecord) => a.date === b.date ? 0 : (a.date > b.date ? -1 : 1)
                        );

                        const html = logRecords.map((logRecord: LogRecord) => logRecord.renderHtml()).join('');
                        const recordCount = logRecords.length;
                        const $bodyContent = $(`<div style="font-family: monospace; max-height: 60vh; text-wrap: wrap; overflow: auto;">${html || '<p>No logs yet.</p>'}</div>`);
                        const $headerContent = $(`<div style="display: flex; justify-content: space-between;">
                        <div>Showing ${recordCount} recent log${recordCount === 1 ? '' : 's'}</div>
                        <div style="margin-right: 34px;">
                            <label for="log-level">Log Level:</label>
                            <select name="log-level" id="log-level">
                                ${(!Environment.isProd() ? '<option value="1">Trace</option>' : '')}
                                <option value="2">Debug</option>
                                <option value="4">Warning</option>
                                <option value="8">Error</option>
                            </select>
                        </div>
                    </div>`);

                        $headerContent.find('#log-level').val(minLogLevel);

                        if (!modal) {
                            modal = new ModalWindow('logs-modal', {
                                show: true,
                                headerContent: $headerContent,
                                htmlContent: $bodyContent
                            }); //just creating the object will display the modal
                        } else {
                            modal.initialize($headerContent, $bodyContent);
                        }

                        $('#log-level').off('change').on('change', async (event: any) => {
                            let minLogLevel = parseInt(event.target.value) as LogLevel;
                            const sessionStorage = new SessionStorageApi();
                            await sessionStorage.SetByKey('MIN_LOG_LEVEL', minLogLevel);

                            //Start over by getting a new iterator
                            const newLogIterator = await Logger.getLogsIterator(false);
                            renderLogs(newLogIterator, take, minLogLevel);
                        });

                        const isEndOfLogs = !!iteration?.done;
                        return isEndOfLogs;
                    }

                    try {
                        const sessionStorage = new SessionStorageApi();
                        const maxLogCount = Logger.KEEP_LAST_N_LOGS; //render all logs in the buffer
                        const logIterator = await Logger.getLogsIterator(false);

                        let userSelectedMinLogLevel = await sessionStorage.GetByKey('MIN_LOG_LEVEL') as LogLevel;
                        const minLogLevel = userSelectedMinLogLevel || (Environment.isProd() ? LogLevel.Warning : LogLevel.Debug);
                        renderLogs(logIterator, maxLogCount, minLogLevel);
                        menu?.remove();

                        //end any pending edits because the z-index for the textboxes in the grid appear over the logs modal
                        Slick.GlobalEditorLock.commitCurrentEdit();
                    } catch (error: any) {
                        const errorMessage = `Could not show logs.
${error.message}`;
                        console.error(errorMessage);
                        alert(errorMessage);
                    }
                });

                const deleteAllSettingsButton = new LinkButton("Factory reset", async () => {
                    try {
                        let promptText = prompt("Warning: all your settings will be deleted. Type 'delete all' below to confirm deletion:") || '';
                        if (promptText.toLowerCase().replaceAll("'", "") === "delete all") {
                            const storageApi = await StorageApiFactory.getStorageApi();
                            const clearingPromise = storageApi.clearAllSettings();

                            //TODO: Logger is not thread-safe. So we can only have one writer in the entire application: background.ts
                            alert("All settings cleared");
                            await clearingPromise;
                            location.reload();
                        } else {
                            menu?.remove();
                        }
                    } catch (error: any) {
                        const errorMessage = `Something went wrong:
${error.message}`;
                        console.error(errorMessage);
                        alert(errorMessage);
                    }
                }, "color: red;");

                const drawerOpen = this.$configFooter.is(':visible');
                const showImportExportDrawerCheckbox = new LinkButton(`${(drawerOpen ? 'Hide' : 'Show')} import/export drawer`,
                    async () => {
                        this.$configFooter.toggle();
                        menu?.remove();
                    });

                const wikiLink = new LinkButton("User guide", async () => {
                    await browser.tabs.create({url: "https://github.com/mukunku/Tab-Close-Gold/wiki"})
                }, undefined, "external-link.png");
                
                const useDarkModeCheckbox = new CheckboxOption("Dark mode", this.useDarkMode || (!this.useLightMode && Environment.prefersDarkMode()),
                    async (checked: boolean) => {
                        const localStorageApi = new LocalStorageApi();
                        localStorageApi.SetByKey(StorageApi.USER_PREFERRED_THEME_KEY, checked ? "dark" : "light");
                        document.location.reload();
                });

                const contextMenuItems = [closeLastTabCheckbox, showLogsButton, showImportExportDrawerCheckbox, useDarkModeCheckbox, deleteAllSettingsButton, wikiLink];
                if (Environment.isDev()) { 
                    const debugStorageDataButton = new LinkButton("Debug storage data", async () => {
                        new ModalWindow('storage-data-modal', {
                                show: true,
                                headerContent: "<div>Storage data</div>",
                                htmlContent: `<pre>${await storageApi.GetAllJSON()}</pre>`
                            }); //just creating the object will display the modal
                        menu?.remove();
                    });
                    contextMenuItems.push(debugStorageDataButton);
                }

                menu = new ContextMenu(contextMenuItems);
                menu.render(this.$systemSettingsButton, 290, 165, "up");

                event.stopPropagation(); //don't trigger onclick handlers we attached in ContextMenu
            } catch (error: any) {
                const errorMessage = `Something went wrong.
${error.message}`;
                console.error(errorMessage);
                alert(errorMessage);
            }
        });

        //make slickgrid checkboxes more responsive
        $('#main-grid').on('blur', 'input.editor-checkbox', function () {
            const editor = this;
            //HACK: Not sure if this is a good idea but it greatly improves the user experience imo.
            //Fixes tab navigation for Chrome as well.
            setTimeout(() => {
                // @ts-ignore: IsActive() works without parameters but it's not in the type file.
                if (editor.isConnected && Slick.GlobalEditorLock.isActive()) {
                    Slick.GlobalEditorLock.commitCurrentEdit();
                }
            });
        });

        //do the same for textboxes
        $('#main-grid').on('blur', 'input.editor-text', function () {
            const editor = this;
            //HACK: Not sure if this is a good idea but it greatly improves the user experience imo.
            //Fixes tab navigation for Chrome as well.
            setTimeout(() => {
                // @ts-ignore: IsActive() works without parameters but it's not in the type file.
                if (editor.isConnected && Slick.GlobalEditorLock.isActive()) {
                    Slick.GlobalEditorLock.commitCurrentEdit();
                }
            });
        });

        //hide context menu's on resize because they look weird otherwise
        $(window).on("resize", function() {
            ContextMenu.removeAll();
        });
    }

    private async saveSettings(): Promise<void> {
        try {
            if (!this.validateAllSettings()) {
                console.warn("Cannot save settings due to failing validations.")
                return;
            }
            let storageApi = await StorageApiFactory.getStorageApi();
            let rawOptions = <UrlPattern[]>this.slickgrid?.getData();
            await storageApi.saveSettings(rawOptions, true);
        } catch (error: any) {
            const errorMessage = `Could not save configurations.
${error.message}`;
            console.error(errorMessage);
            alert(errorMessage);
        }
    }

    private validateAllSettings(): Boolean {
        let isValid = true;
        let gridData: UrlPattern[] = this.slickgrid?.getData();
        
        for (let rowIndex = 0; rowIndex < gridData.length; rowIndex++) {
            let urlPattern = gridData[rowIndex];
            if ((urlPattern.pattern || '').trim() === '') {
                isValid = false;
                this.flashPatternCell(rowIndex);
            } else if (urlPattern.isRegex) {
                try {
                    new RegExp(urlPattern.pattern);
                } catch (error) {
                    isValid = false;
                    this.flashPatternCell(rowIndex);
                }
            }
        }

        return isValid;
    }

    private flashPatternCell(rowIndex: number) : void {
        this.slickgrid?.flashCell(rowIndex,
            this.slickgrid.getColumns().findIndex(c => c.id === "pattern"),
            200);
    }

    //Ignores casing, spaces and underscores, so "url or title" matches Url_or_Title. Anything unknown becomes Url.
    private static parseMatchBy(value: unknown): MatchBy {
        const normalize = (text: string) => text.toLowerCase().replace(/[\s_]/g, '');
        //isNaN skips the enum's reverse mapping keys ("0", "1", "2"), which map to names instead of numbers
        const name = Object.keys(MatchBy).find(key => isNaN(Number(key)) && normalize(key) === normalize(String(value)));
        return name ? MatchBy[name as keyof typeof MatchBy] : MatchBy.Url;
    }

    private async updateStorageUsageProgressBar(storageType?: ChromeStorageType): Promise<void> {
        let storageApi = await StorageApiFactory.getStorageApi(storageType);
        let storageUsage = await storageApi.getStorageUsage();
        var percentageText = storageUsage.percentage.toFixed(2) + '%';

        $('#storage-usage-progress-bar')
            .prop('max', storageUsage.maxBytes)
            .prop('value', storageUsage.bytesUsed)
            .text(percentageText);
        $('#storage-usage-percentage-text').text(percentageText);
    }

    private populateGrid(selector: string, rows: Array<any>, columns: Slick.Column<any>[], gridOptions: Slick.GridOptions<any>): void {
        this.slickgrid = new Slick.Grid(selector, rows, columns, gridOptions);
        this.slickgrid.onClick.subscribe(async (event, args) => {
            try {
                const gridRow = args.grid.getData()[args.row] as UrlPattern;

                if (!gridRow) {
                    //Seen this happen once so adding this if check just in case
                    return;
                }

                if (args.grid.getColumns()[args.cell].id === "delayInMs") {
                    let currentDelay = gridRow.delayInMs > 0 ? gridRow.delayInMs : 1000;
                    let delay = prompt(`Enter delay in milliseconds before tab should be closed (max ${UrlPattern.MAX_DELAY_IN_MILLISECONDS / 1000} seconds, 0 = disabled)`,
                        currentDelay.toString());
                    let delayInMs = Math.min(UrlPattern.MAX_DELAY_IN_MILLISECONDS, parseInt(delay));
                    if (delayInMs >= 0) {
                        gridRow.delayInMs = delayInMs;
                        await this.saveSettings();
                        this.slickgrid!.invalidateAllRows();
                        this.slickgrid!.render();
                    }
                } else if (args.grid.getColumns()[args.cell].id === "settings") {
                    this.showContextMenu(args.grid, args.row, args.cell, event);
                }
            }
            catch (error: any) {
                const errorMessage = `An error occurred while populating the grid:
${error.message}`;
                console.error(errorMessage);
                alert(errorMessage);
            }
        });

        this.slickgrid.onSort.subscribe((e, args) => {
            var col = args.sortCol;
            rows.sort(function (dataRow1, dataRow2) {
                var field = col!.field;
                var sign = args.sortAsc ? 1 : -1;
                var value1 = dataRow1[field!], value2 = dataRow2[field!];
                var result = (value1 == value2 ? 0 : (value1 > value2 ? 1 : -1)) * sign;
                if (result != 0) {
                    return result;
                }
                return 0;
            });
            this.slickgrid!.invalidate();
            this.slickgrid!.render();
        });

        this.slickgrid.onAddNewRow.subscribe(async (e, args) => {
            var newRow = args.item;
            newRow.enabled = true;
            newRow.isRegex = false;
            newRow.hitCount = 0;
            newRow.lastHits = [];
            newRow.delayInMs = 0;
            newRow.lastHitOn = null;
            newRow.matchBy = MatchBy.Url;
            newRow.pattern = newRow.pattern && newRow.pattern.trim();

            args.grid.getData().splice(args.grid.getDataLength(), 1, newRow);
            args.grid.invalidateRow(args.grid.getDataLength() - 1);
            args.grid.updateRowCount();
            args.grid.render();

            await this.saveSettings();
        });

        this.slickgrid.onCellChange.subscribe(async (e, args) => {
            args.item.pattern = args.item.pattern && args.item.pattern.trim();
            if (args.item.pattern && args.item.isRegex) {
                try {
                    new RegExp(args.item.pattern);
                } catch (error) {
                    alert("Your pattern is not a valid regular expression.");
                    this.flashPatternCell(args.row);
                    return;
                }
            } else if (!args.item.pattern) {
                alert("You cannot leave the Search Pattern empty.");
                this.flashPatternCell(args.row);
                return;
            }
            await this.saveSettings();
        });

        //Hide context menus on scroll so it doesn't look weird
        this.slickgrid.onScroll.subscribe((e, args) => {
            ContextMenu.removeAll();
        });
    }

    private showContextMenu(grid: Slick.Grid<UrlPattern>, row: number, cell: number, event: Slick.EventData): void {
        const saveSettings = async () => {
            this.slickgrid!.invalidateAllRows();
            this.slickgrid!.render();
            await this.saveSettings();
        };
        if (OptionsJS.contextMenuOpenForRow === row) {
            //Allow context menu to close since user clicked the same cell
            return;
        }

        const gridRow = grid.getData()[row];
        let menu: ContextMenu | null = null;

        const lastHitsButton = new LinkButton("Last hits", () => {
            let lastHits = gridRow.lastHits as string[];
            let message = "Not hit yet!";
            if (Array.isArray(lastHits) && lastHits.length > 0) {
                let messageBuilder = [`Showing last ${UrlPattern.LAST_HIT_HISTORY_COUNT} hits (most recent first)`];
                console.log(`Printing hits for pattern: ${gridRow.pattern}`);
                let index = 1;
                for (let i = lastHits.length - 1; i >= 0; i--) {
                    //Trim the url so it fits in the alert box
                    const maxUrlLength = 48;
                    let lastHitTrimmed = lastHits[i].length > maxUrlLength ?
                        lastHits[i].substring(0, maxUrlLength - 3) + "..."
                        : lastHits[i];
                    messageBuilder.push(`${index}. ${lastHitTrimmed}`);

                    //incase urls are really long, let users at least be able to check F12 console
                    console.log(`${index}. ${lastHits[i]}`);

                    index++;
                }
                messageBuilder.push(""); //empty line 
                messageBuilder.push("Note: Check F12 console for full urls if trimmed");
                message = messageBuilder.join("\r\n");
            }
            alert(message);
            menu?.remove();
            return Promise.resolve();
        });

        const isRegexCheckbox = new CheckboxOption("Is RegEx?", gridRow.isRegex, async (checked: boolean) => {
            if (checked) {
                try {
                    new RegExp(gridRow.pattern);
                } catch {
                    alert("Your pattern is not a valid regular expression.");
                    $(`#${isRegexCheckbox.id}`).prop('checked', false); //untick it since we didn't save anything
                    return;
                }
            }
            gridRow.isRegex = checked;
            await saveSettings();
        }, 'user-select: none;');

        let currentValue = "Url";
        if (gridRow.matchBy === MatchBy.Url) {
            currentValue = "Url";
        } else if (gridRow.matchBy === MatchBy.Title) {
            currentValue = "Title";
        } else if (gridRow.matchBy === MatchBy.Url_or_Title) {
            currentValue = "Url or Title";
        }

        const matchByDropdown = new DropdownOption("Match by: ", ["Url", "Title", "Url or Title"], currentValue, async (dropdown: string) => {
            if (dropdown === "Url") {
                gridRow.matchBy = MatchBy.Url;
            } else if (dropdown === "Title") {
                gridRow.matchBy = MatchBy.Title;
            } else if (dropdown === "Url or Title") {
                gridRow.matchBy = MatchBy.Url_or_Title;
            } else {
                return;
            }
            await saveSettings();
        });

        const resetHitsButton = new LinkButton("Reset hits", async () => {
            if (confirm("Are you sure you want to reset hits?")) {
                gridRow.hitCount = 0;
                gridRow.lastHits = [];
                gridRow.lastHitOn = null;
                await saveSettings();
            }
            menu?.remove();
        });

        const deleteRowButton = new LinkButton("Delete", async () => {
            if (confirm("Are you sure you want to delete?")) {
                grid.getData().splice(row, 1);
                this.slickgrid!.invalidateAllRows();
                this.slickgrid!.render();
                await this.saveSettings();
            }
            menu?.remove();
        }, "color: red;");

        const $clickedCell = $(grid.getCellNode(row, cell));

        //color the clicked cell to make it more obvious
        $clickedCell.css("background-color", "cornsilk");

        menu = new ContextMenu([lastHitsButton, isRegexCheckbox, matchByDropdown, resetHitsButton, deleteRowButton], 
            () => {
                //$clickedCell won't exist if the grid gets re-rendered due to a setting change
                $clickedCell.css("background-color", "");
                $('.option-icon.d-block').removeClass('d-block');
                OptionsJS.contextMenuOpenForRow = -1;
            });

        menu.render($clickedCell, 165, 150);

        //also show setting icons for the row
        $clickedCell.siblings('.search-pattern-cell').children('.option-icon').addClass('d-block');
        //if the user changes a setting in the context menu the grid will get re-rendered, so we have to tell it which row we're still editing
        OptionsJS.contextMenuOpenForRow = row;

        event.stopPropagation(); //don't trigger onclick handlers we attached in ContextMenu
    }
}

//equivalent to $(document).ready(...)
$(function () {
    new OptionsJS().init();
});
