/* 由 scripts/gen-contract.mjs 生成 —— 请勿手改。源: contract/ipc-channels.json */
/* 抽取源: E:\Games\EveJS-v0.12.8\launcher\launcher */
/* 注入方式: tauri.conf.json → withGlobalTauri:false + initialization_script */
/* 传输层对齐 @tauri-apps/api：invoke + transformCallback 都挂在 __TAURI_INTERNALS__ 上 */
(function () {
  "use strict";
  var DISPATCH = "launcher_invoke";
  function bridge() {
    var api = window.__TAURI_INTERNALS__;
    if (!api || typeof api.invoke !== "function" || typeof api.transformCallback !== "function") {
      throw new Error("window.__TAURI_INTERNALS__ 未注入：页面不在 Tauri WebView 中，或 Tauri 版本不兼容");
    }
    return api;
  }
  function request(channel, args) {
    return bridge().invoke(DISPATCH, { channel: channel, args: args });
  }
  /** 无回包通道：与 Electron ipcRenderer.send 语义一致 */
  function fire(channel, args) {
    request(channel, args).catch(function () {});
  }
  /** 解除监听：先清 JS 侧回调表再通知事件插件（对齐 @tauri-apps/api/event 的 unlisten） */
  function unlisten(channel, eventId) {
    var events = window.__TAURI_EVENT_PLUGIN_INTERNALS__;
    if (events && typeof events.unregisterListener === "function") events.unregisterListener(channel, eventId);
    bridge().invoke("plugin:event|unlisten", { event: channel, eventId: eventId }).catch(function () {});
  }
  /** 事件订阅：载荷统一是数组，按位置展开成多参数回调（对齐 Electron） */
  function on(channel, cb) {
    var api = bridge();
    var eventId = null;
    var disposed = false;
    api.invoke("plugin:event|listen", {
      event: channel,
      target: { kind: "Any" },
      handler: api.transformCallback(function (event) {
        var payload = event.payload;
        return cb.apply(null, Array.isArray(payload) ? payload : [payload]);
      })
    }).then(function (id) {
      if (disposed) unlisten(channel, id);
      else eventId = id;
    }).catch(function () {});
    return function () {
      disposed = true;
      if (eventId !== null) { var id = eventId; eventId = null; unlisten(channel, id); }
    };
  }
  var api = {
    accountsCheckRunning: function () { return request("accounts:checkRunning", []); },
    accountsCreate: function (user, password, isGM) { return request("accounts:create", [user, password, isGM]); },
    accountsDelete: function (target, apply) { return request("accounts:delete", [target, apply]); },
    accountsDeleteCharacter: function (target, apply) { return request("accounts:deleteCharacter", [target, apply]); },
    accountsLaunch: function (user, characterId) { return request("accounts:launch", [user, characterId]); },
    accountsList: function () { return request("accounts:list", []); },
    accountsLogotypes: function (requests) { return request("accounts:logotypes", [requests]); },
    accountsOnline: function () { return request("accounts:online", []); },
    accountsSetPassword: function (user, oldPw, newPw) { return request("accounts:setPassword", [user, oldPw, newPw]); },
    accountsVerify: function (user, password) { return request("accounts:verify", [user, password]); },
    allianceLogoDelete: function (id) { return request("allianceLogo:delete", [id]); },
    allianceLogoList: function () { return request("allianceLogo:list", []); },
    allianceLogoUpload: function (payload) { return request("allianceLogo:upload", [payload]); },
    appInfo: function () { return request("app:info", []); },
    appQuit: function () { return request("app:quit", []); },
    authorExportKey: function () { return request("author:exportKey", []); },
    authorGet: function () { return request("author:get", []); },
    authorImportKey: function () { return request("author:importKey", []); },
    authorOpenKeyFolder: function () { return request("author:openKeyFolder", []); },
    authorSetName: function (name) { return request("author:setName", [name]); },
    certEnsure: function () { return request("cert:ensure", []); },
    configRepairClientDisplay: function () { return request("config:repairClientDisplay", []); },
    configSetClient: function (patch) { return request("config:setClient", [patch]); },
    configSetRepoRoot: function (repoRoot) { return request("config:setRepoRoot", [repoRoot]); },
    dangerCacheSize: function () { return request("danger:cacheSize", []); },
    dangerClearCache: function () { return request("danger:clearCache", []); },
    dangerEraseWorld: function () { return request("danger:eraseWorld", []); },
    dangerResetConfig: function () { return request("danger:resetConfig", []); },
    databaseBackup: function () { return request("database:backup", []); },
    databaseBackups: function () { return request("database:backups", []); },
    databaseDeleteRow: function (table, values) { return request("database:delete", [table, values]); },
    databaseInsertRow: function (table, values) { return request("database:insert", [table, values]); },
    databaseOpenFolder: function () { return request("database:openFolder", []); },
    databaseOverview: function () { return request("database:overview", []); },
    databaseRestore: function (name) { return request("database:restore", [name]); },
    databaseSaveRow: function (table, values) { return request("database:save", [table, values]); },
    databaseTable: function (table, limit, offset, search) { return request("database:table", [table, limit, offset, search]); },
    downloadCancel: function () { return request("download:cancel", []); },
    downloadClientIndex: function () { return request("download:clientIndex", []); },
    downloadIndex: function () { return request("download:index", []); },
    downloadSaveAs: function (file, suggestedName) { return request("download:saveAs", [file, suggestedName]); },
    engageStart: function () { return request("engage:start", []); },
    engageStop: function () { return request("engage:stop", []); },
    enhancementInstall: function () { return request("enhancement:install", []); },
    enhancementRecover: function () { return request("enhancement:recover", []); },
    enhancementRefresh: function () { return request("enhancement:refresh", []); },
    enhancementRemove: function () { return request("enhancement:remove", []); },
    enhancementSettingsGet: function (account) { return request("enhancement:settingsGet", [account]); },
    enhancementSettingsSave: function (account, neural) { return request("enhancement:settingsSave", [account, neural]); },
    enhancementStatus: function () { return request("enhancement:status", []); },
    enhancementUpdate: function () { return request("enhancement:update", []); },
    enhancementVerify: function () { return request("enhancement:verify", []); },
    envCheck: function () { return request("env:check", []); },
    gameConfigRead: function () { return request("gameConfig:read", []); },
    gameConfigSave: function (patch) { return request("gameConfig:save", [patch]); },
    getConfig: function () { return request("config:get", []); },
    healthCheck: function () { return request("health:check", []); },
    healthPing: function () { return request("health:ping", []); },
    hotreloadApply: function (input) { return request("hotreload:apply", [input]); },
    hotreloadRestore: function (snapshotId) { return request("hotreload:restore", [snapshotId]); },
    hotreloadState: function () { return request("hotreload:state", []); },
    initRun: function (key) { return request("init:run", [key]); },
    initState: function () { return request("init:state", []); },
    logArchives: function () { return request("log:archives", []); },
    logClearArchives: function () { return request("log:clearArchives", []); },
    loginStart: function (user, password, remember, characterId) { return request("login:start", [user, password, remember, characterId]); },
    logOpenArchive: function (group, name) { return request("log:openArchive", [group, name]); },
    marketAdjustStock: function (input) { return request("market:adjustStock", [input]); },
    marketAdminCancel: function (orderId) { return request("marketAdmin:cancel", [orderId]); },
    marketAdminModify: function (payload) { return request("marketAdmin:modify", [payload]); },
    marketAdminOrders: function (ownerId, corp) { return request("marketAdmin:orders", [ownerId, corp]); },
    marketAdminPlace: function (payload) { return request("marketAdmin:place", [payload]); },
    marketAdminStatus: function () { return request("marketAdmin:status", []); },
    marketBook: function (typeId) { return request("market:book", [typeId]); },
    marketCatalog: function () { return request("market:catalog", []); },
    marketOverview: function () { return request("market:overview", []); },
    marketSetTypeAttributes: function (input) { return request("market:setTypeAttributes", [input]); },
    marketTrades: function (limit) { return request("market:trades", [limit]); },
    marketTypeInfo: function (typeId, lang) { return request("market:typeInfo", [typeId, lang]); },
    metricsGet: function () { return request("metrics:get", []); },
    modPanelAction: function (id, action, params) { return request("modPanel:action", [id, action, params]); },
    modPanelDescribe: function (id) { return request("modPanel:describe", [id]); },
    modPanelList: function () { return request("modPanel:list", []); },
    modPanelState: function (id) { return request("modPanel:state", [id]); },
    modsAuthoringDoc: function () { return request("mods:authoringDoc", []); },
    modsAuthoringDocText: function (lang) { return request("mods:authoringDocText", [lang]); },
    modsClaimCandidates: function (opts) { return request("mods:claimCandidates", [opts]); },
    modsClaimMod: function (folder) { return request("mods:claimMod", [folder]); },
    modsCreate: function (draft) { return request("mods:create", [draft]); },
    modsCreateFolder: function () { return request("mods:createFolder", []); },
    modsForgetSubmission: function (id) { return request("mods:forgetSubmission", [id]); },
    modsGithubTokenCheck: function (token) { return request("mods:githubTokenCheck", [token]); },
    modsGithubTokenClear: function () { return request("mods:githubTokenClear", []); },
    modsGithubTokenSave: function (token) { return request("mods:githubTokenSave", [token]); },
    modsGithubTokenStatus: function () { return request("mods:githubTokenStatus", []); },
    modsImportZip: function () { return request("mods:importZip", []); },
    modsList: function () { return request("mods:list", []); },
    modsMarketInstall: function (entry) { return request("mods:marketInstall", [entry]); },
    modsMarketList: function (force) { return request("mods:marketList", [force]); },
    modsMyMods: function () { return request("mods:myMods", []); },
    modsMySubmissions: function () { return request("mods:mySubmissions", []); },
    modsOpenAuthoringDoc: function () { return request("mods:openAuthoringDoc", []); },
    modsOpenFolder: function () { return request("mods:openFolder", []); },
    modsOpenModFolder: function (folder) { return request("mods:openModFolder", [folder]); },
    modsPlan: function () { return request("mods:plan", []); },
    modsPreflight: function (opts) { return request("mods:preflight", [opts]); },
    modsPublishOwnRepo: function (id, version, repo, giteeUrl) { return request("mods:publishOwnRepo", [id, version, repo, giteeUrl]); },
    modsReadme: function (folder) { return request("mods:readme", [folder]); },
    modsRegisterSource: function (id, version) { return request("mods:registerSource", [id, version]); },
    modsReplyRetract: function (input) { return request("mods:replyRetract", [input]); },
    modsReplySubmit: function (input) { return request("mods:replySubmit", [input]); },
    modsReportReview: function (input) { return request("mods:reportReview", [input]); },
    modsRevealSubmissionZip: function (zipPath) { return request("mods:revealSubmissionZip", [zipPath]); },
    modsReviewRetract: function (input) { return request("mods:reviewRetract", [input]); },
    modsReviews: function (modId, force) { return request("mods:reviews", [modId, force]); },
    modsReviewSubmit: function (input) { return request("mods:reviewSubmit", [input]); },
    modsSaveText: function (defaultName, content) { return request("mods:saveText", [defaultName, content]); },
    modsSetEnabled: function (folder, enabled) { return request("mods:setEnabled", [folder, enabled]); },
    modsSetOrder: function (folders) { return request("mods:setOrder", [folders]); },
    modsSign: function (folder) { return request("mods:sign", [folder]); },
    modsStarSet: function (input) { return request("mods:starSet", [input]); },
    modsSubmitGithub: function (id, version) { return request("mods:submitGithub", [id, version]); },
    modsSubmitPrepare: function (input) { return request("mods:submitPrepare", [input]); },
    modsTemplates: function () { return request("mods:templates", []); },
    modsUninstall: function (folder) { return request("mods:uninstall", [folder]); },
    modsUpdateMeta: function (folder, patch) { return request("mods:updateMeta", [folder, patch]); },
    openExternal: function (url) { return request("shell:openExternal", [url]); },
    pilotEditorCatalog: function (locale) { return request("pilotEditor:catalog", [locale]); },
    pilotEditorList: function () { return request("pilotEditor:list", []); },
    pilotEditorPortrait: function (characterId, size) { return request("pilotEditor:portrait", [characterId, size]); },
    pilotEditorRead: function (characterId, locale) { return request("pilotEditor:read", [characterId, locale]); },
    pilotEditorSave: function (payload) { return request("pilotEditor:save", [payload]); },
    pilotEditorSearch: function (kind, query, locale) { return request("pilotEditor:search", [kind, query, locale]); },
    readServerLog: function () { return request("log:read", []); },
    remoteLinuxAction: function (options, action) { return request("remote:linuxAction", [options, action]); },
    remoteLinuxCancel: function () { return request("remote:linuxCancel", []); },
    remoteLinuxCheck: function (options) { return request("remote:linuxCheck", [options]); },
    remoteLinuxDeploy: function (options) { return request("remote:linuxDeploy", [options]); },
    remoteLinuxLogs: function (options) { return request("remote:linuxLogs", [options]); },
    remoteLinuxTest: function (options) { return request("remote:linuxTest", [options]); },
    serverDeploy: function (target, file, version, options) { return request("server:deploy", [target, file, version, options]); },
    serverDeployCancel: function () { return request("server:deployCancel", []); },
    serverDeployOpenLog: function () { return request("server:deployOpenLog", []); },
    serverDeployPickDir: function (title) { return request("server:deployPickDir", [title]); },
    serverUpdateApply: function (version, resume) { return request("server:updateApply", [version, resume]); },
    serverUpdateCheck: function () { return request("server:updateCheck", []); },
    serverUpdateDownload: function (file, version) { return request("server:updateDownload", [file, version]); },
    serviceRestart: function (id) { return request("service:restart", [id]); },
    servicesList: function () { return request("services:list", []); },
    serviceStart: function (id) { return request("service:start", [id]); },
    serviceStop: function (id) { return request("service:stop", [id]); },
    settingsGet: function () { return request("settings:get", []); },
    settingsSet: function (patch) { return request("settings:set", [patch]); },
    sponsorsSnapshot: function (force) { return request("sponsors:snapshot", [force]); },
    storeEditorBackups: function () { return request("storeEditor:backups", []); },
    storeEditorItemLookup: function (typeIDs) { return request("storeEditor:itemLookup", [typeIDs]); },
    storeEditorRead: function () { return request("storeEditor:read", []); },
    storeEditorRestore: function (id) { return request("storeEditor:restore", [id]); },
    storeEditorRestoreOfficial: function (force) { return request("storeEditor:restoreOfficial", [force]); },
    storeEditorSave: function (authority) { return request("storeEditor:save", [authority]); },
    updateApply: function () { return request("update:apply", []); },
    updateCheck: function () { return request("update:check", []); },
    updateDownload: function () { return request("update:download", []); },
    updateState: function () { return request("update:state", []); },
    backupMigrateStatus: function () { return request("backup:migrateStatus", []); },
    backupMigrate: function () { return request("backup:migrate", []); },
    achievementsAnnounce: function (input) { return request("achievements:announce", [input]); },
    achievementsFeed: function (force) { return request("achievements:feed", [force]); },
    achievementsXmpp: function (input) { return request("achievements:xmpp", [input]); },
    achievementsMiningVolume: function (input) { return request("achievements:miningVolume", [input]); },
    achievementsGmTaint: function (input) { return request("achievements:gmTaint", [input]); },
    achievementsReadonlyMetrics: function (input) { return request("achievements:readonlyMetrics", [input]); },
    modsMarketCancel: function (id) { fire("mods:marketCancel", [id]); },
    terminalInput: function (tabId, data) { fire("terminal:input", [tabId, data]); },
    terminalResize: function (tabId, cols, rows) { fire("terminal:resize", [tabId, cols, rows]); },
    updateCancel: function () { fire("update:cancel", []); },
    windowClose: function () { fire("window:close", []); },
    windowHideToTray: function () { fire("window:hideToTray", []); },
    windowMinimize: function () { fire("window:minimize", []); },
    windowToggleMaximize: function () { fire("window:toggleMaximize", []); },
    onAppCloseRequested: function (cb) { return on("app:closeRequested", cb); },
    onDownloadProgress: function (cb) { return on("download:progress", cb); },
    onEnhancementProgress: function (cb) { return on("enhancement:progress", cb); },
    onInitChanged: function (cb) { return on("init:changed", cb); },
    onModDownloadProgress: function (cb) { return on("mod:downloadProgress", cb); },
    onModPublishProgress: function (cb) { return on("mod:publishProgress", cb); },
    onServerDeployProgress: function (cb) { return on("server:deployProgress", cb); },
    onServerUpdateProgress: function (cb) { return on("server:updateProgress", cb); },
    onServicesChanged: function (cb) { return on("services:changed", cb); },
    onTerminalData: function (cb) { return on("terminal:data", cb); },
    onTerminalExit: function (cb) { return on("terminal:exit", cb); },
    onUpdateChanged: function (cb) { return on("update:changed", cb); },
  };
  window.api = api;
})();