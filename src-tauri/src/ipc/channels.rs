//! 由 scripts/gen-contract.mjs 生成 —— 请勿手改。源: contract/ipc-channels.json
//! 抽取源: E:\Games\EveJS-v0.12.8\launcher\launcher
//! 生成时间: 2026-12-31T12:13:53.565Z

#![allow(dead_code)]

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelKind {
    Invoke,
    Send,
    Event,
}

#[derive(Debug, Clone, Copy)]
pub struct ChannelSpec {
    pub channel: &'static str,
    pub api: &'static str,
    pub kind: ChannelKind,
}

pub const REQUEST_COUNT: usize = 180;
pub const EVENT_COUNT: usize = 12;

#[rustfmt::skip]
pub const CHANNELS: &[ChannelSpec] = &[
    ChannelSpec { channel: "accounts:checkRunning", api: "accountsCheckRunning", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "accounts:create", api: "accountsCreate", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "accounts:delete", api: "accountsDelete", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "accounts:deleteCharacter", api: "accountsDeleteCharacter", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "accounts:launch", api: "accountsLaunch", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "accounts:list", api: "accountsList", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "accounts:logotypes", api: "accountsLogotypes", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "accounts:online", api: "accountsOnline", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "accounts:setPassword", api: "accountsSetPassword", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "accounts:verify", api: "accountsVerify", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "achievements:announce", api: "achievementsAnnounce", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "achievements:feed", api: "achievementsFeed", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "achievements:gmTaint", api: "achievementsGmTaint", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "achievements:miningVolume", api: "achievementsMiningVolume", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "achievements:readonlyMetrics", api: "achievementsReadonlyMetrics", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "achievements:xmpp", api: "achievementsXmpp", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "allianceLogo:delete", api: "allianceLogoDelete", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "allianceLogo:list", api: "allianceLogoList", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "allianceLogo:upload", api: "allianceLogoUpload", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "app:info", api: "appInfo", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "app:quit", api: "appQuit", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "author:exportKey", api: "authorExportKey", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "author:get", api: "authorGet", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "author:importKey", api: "authorImportKey", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "author:openKeyFolder", api: "authorOpenKeyFolder", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "author:setName", api: "authorSetName", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "backup:migrate", api: "backupMigrate", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "backup:migrateStatus", api: "backupMigrateStatus", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "cert:ensure", api: "certEnsure", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "config:get", api: "getConfig", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "config:repairClientDisplay", api: "configRepairClientDisplay", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "config:setClient", api: "configSetClient", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "config:setRepoRoot", api: "configSetRepoRoot", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "danger:cacheSize", api: "dangerCacheSize", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "danger:clearCache", api: "dangerClearCache", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "danger:eraseWorld", api: "dangerEraseWorld", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "danger:resetConfig", api: "dangerResetConfig", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "database:backup", api: "databaseBackup", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "database:backups", api: "databaseBackups", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "database:delete", api: "databaseDeleteRow", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "database:insert", api: "databaseInsertRow", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "database:openFolder", api: "databaseOpenFolder", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "database:overview", api: "databaseOverview", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "database:restore", api: "databaseRestore", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "database:save", api: "databaseSaveRow", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "database:table", api: "databaseTable", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "download:cancel", api: "downloadCancel", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "download:clientIndex", api: "downloadClientIndex", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "download:index", api: "downloadIndex", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "download:saveAs", api: "downloadSaveAs", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "engage:start", api: "engageStart", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "engage:stop", api: "engageStop", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "enhancement:install", api: "enhancementInstall", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "enhancement:recover", api: "enhancementRecover", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "enhancement:refresh", api: "enhancementRefresh", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "enhancement:remove", api: "enhancementRemove", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "enhancement:settingsGet", api: "enhancementSettingsGet", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "enhancement:settingsSave", api: "enhancementSettingsSave", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "enhancement:status", api: "enhancementStatus", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "enhancement:update", api: "enhancementUpdate", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "enhancement:verify", api: "enhancementVerify", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "env:check", api: "envCheck", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "gameConfig:read", api: "gameConfigRead", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "gameConfig:save", api: "gameConfigSave", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "health:check", api: "healthCheck", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "health:ping", api: "healthPing", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "hotreload:apply", api: "hotreloadApply", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "hotreload:restore", api: "hotreloadRestore", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "hotreload:state", api: "hotreloadState", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "init:run", api: "initRun", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "init:state", api: "initState", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "log:archives", api: "logArchives", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "log:clearArchives", api: "logClearArchives", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "log:openArchive", api: "logOpenArchive", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "log:read", api: "readServerLog", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "login:start", api: "loginStart", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "market:adjustStock", api: "marketAdjustStock", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "market:book", api: "marketBook", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "market:catalog", api: "marketCatalog", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "market:overview", api: "marketOverview", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "market:setTypeAttributes", api: "marketSetTypeAttributes", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "market:trades", api: "marketTrades", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "market:typeInfo", api: "marketTypeInfo", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "marketAdmin:cancel", api: "marketAdminCancel", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "marketAdmin:modify", api: "marketAdminModify", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "marketAdmin:orders", api: "marketAdminOrders", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "marketAdmin:place", api: "marketAdminPlace", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "marketAdmin:status", api: "marketAdminStatus", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "metrics:get", api: "metricsGet", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "modPanel:action", api: "modPanelAction", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "modPanel:describe", api: "modPanelDescribe", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "modPanel:list", api: "modPanelList", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "modPanel:state", api: "modPanelState", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:authoringDoc", api: "modsAuthoringDoc", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:authoringDocText", api: "modsAuthoringDocText", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:claimCandidates", api: "modsClaimCandidates", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:claimMod", api: "modsClaimMod", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:create", api: "modsCreate", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:createFolder", api: "modsCreateFolder", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:forgetSubmission", api: "modsForgetSubmission", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:githubTokenCheck", api: "modsGithubTokenCheck", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:githubTokenClear", api: "modsGithubTokenClear", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:githubTokenSave", api: "modsGithubTokenSave", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:githubTokenStatus", api: "modsGithubTokenStatus", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:importZip", api: "modsImportZip", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:list", api: "modsList", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:marketCancel", api: "modsMarketCancel", kind: ChannelKind::Send },
    ChannelSpec { channel: "mods:marketInstall", api: "modsMarketInstall", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:marketList", api: "modsMarketList", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:myMods", api: "modsMyMods", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:mySubmissions", api: "modsMySubmissions", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:openAuthoringDoc", api: "modsOpenAuthoringDoc", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:openFolder", api: "modsOpenFolder", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:openModFolder", api: "modsOpenModFolder", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:plan", api: "modsPlan", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:preflight", api: "modsPreflight", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:publishOwnRepo", api: "modsPublishOwnRepo", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:readme", api: "modsReadme", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:registerSource", api: "modsRegisterSource", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:replyRetract", api: "modsReplyRetract", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:replySubmit", api: "modsReplySubmit", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:reportReview", api: "modsReportReview", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:revealSubmissionZip", api: "modsRevealSubmissionZip", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:reviewRetract", api: "modsReviewRetract", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:reviews", api: "modsReviews", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:reviewSubmit", api: "modsReviewSubmit", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:saveText", api: "modsSaveText", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:setEnabled", api: "modsSetEnabled", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:setOrder", api: "modsSetOrder", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:sign", api: "modsSign", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:starSet", api: "modsStarSet", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:submitGithub", api: "modsSubmitGithub", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:submitPrepare", api: "modsSubmitPrepare", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:templates", api: "modsTemplates", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:uninstall", api: "modsUninstall", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "mods:updateMeta", api: "modsUpdateMeta", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "pilotEditor:catalog", api: "pilotEditorCatalog", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "pilotEditor:list", api: "pilotEditorList", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "pilotEditor:portrait", api: "pilotEditorPortrait", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "pilotEditor:read", api: "pilotEditorRead", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "pilotEditor:save", api: "pilotEditorSave", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "pilotEditor:search", api: "pilotEditorSearch", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "remote:linuxAction", api: "remoteLinuxAction", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "remote:linuxCancel", api: "remoteLinuxCancel", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "remote:linuxCheck", api: "remoteLinuxCheck", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "remote:linuxDeploy", api: "remoteLinuxDeploy", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "remote:linuxLogs", api: "remoteLinuxLogs", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "remote:linuxTest", api: "remoteLinuxTest", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "server:deploy", api: "serverDeploy", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "server:deployCancel", api: "serverDeployCancel", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "server:deployOpenLog", api: "serverDeployOpenLog", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "server:deployPickDir", api: "serverDeployPickDir", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "server:updateApply", api: "serverUpdateApply", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "server:updateCheck", api: "serverUpdateCheck", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "server:updateDownload", api: "serverUpdateDownload", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "service:restart", api: "serviceRestart", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "service:start", api: "serviceStart", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "service:stop", api: "serviceStop", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "services:list", api: "servicesList", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "settings:get", api: "settingsGet", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "settings:set", api: "settingsSet", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "shell:openExternal", api: "openExternal", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "sponsors:snapshot", api: "sponsorsSnapshot", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "storeEditor:backups", api: "storeEditorBackups", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "storeEditor:itemLookup", api: "storeEditorItemLookup", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "storeEditor:read", api: "storeEditorRead", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "storeEditor:restore", api: "storeEditorRestore", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "storeEditor:restoreOfficial", api: "storeEditorRestoreOfficial", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "storeEditor:save", api: "storeEditorSave", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "terminal:input", api: "terminalInput", kind: ChannelKind::Send },
    ChannelSpec { channel: "terminal:resize", api: "terminalResize", kind: ChannelKind::Send },
    ChannelSpec { channel: "update:apply", api: "updateApply", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "update:cancel", api: "updateCancel", kind: ChannelKind::Send },
    ChannelSpec { channel: "update:check", api: "updateCheck", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "update:download", api: "updateDownload", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "update:state", api: "updateState", kind: ChannelKind::Invoke },
    ChannelSpec { channel: "window:close", api: "windowClose", kind: ChannelKind::Send },
    ChannelSpec { channel: "window:hideToTray", api: "windowHideToTray", kind: ChannelKind::Send },
    ChannelSpec { channel: "window:minimize", api: "windowMinimize", kind: ChannelKind::Send },
    ChannelSpec { channel: "window:toggleMaximize", api: "windowToggleMaximize", kind: ChannelKind::Send },
    ChannelSpec { channel: "app:closeRequested", api: "onAppCloseRequested", kind: ChannelKind::Event },
    ChannelSpec { channel: "download:progress", api: "onDownloadProgress", kind: ChannelKind::Event },
    ChannelSpec { channel: "enhancement:progress", api: "onEnhancementProgress", kind: ChannelKind::Event },
    ChannelSpec { channel: "init:changed", api: "onInitChanged", kind: ChannelKind::Event },
    ChannelSpec { channel: "mod:downloadProgress", api: "onModDownloadProgress", kind: ChannelKind::Event },
    ChannelSpec { channel: "mod:publishProgress", api: "onModPublishProgress", kind: ChannelKind::Event },
    ChannelSpec { channel: "server:deployProgress", api: "onServerDeployProgress", kind: ChannelKind::Event },
    ChannelSpec { channel: "server:updateProgress", api: "onServerUpdateProgress", kind: ChannelKind::Event },
    ChannelSpec { channel: "services:changed", api: "onServicesChanged", kind: ChannelKind::Event },
    ChannelSpec { channel: "terminal:data", api: "onTerminalData", kind: ChannelKind::Event },
    ChannelSpec { channel: "terminal:exit", api: "onTerminalExit", kind: ChannelKind::Event },
    ChannelSpec { channel: "update:changed", api: "onUpdateChanged", kind: ChannelKind::Event },
];

/// 按通道名查规范（线性扫描即可，通道数量级为百）
pub fn spec(channel: &str) -> Option<&'static ChannelSpec> {
    CHANNELS.iter().find(|item| item.channel == channel)
}

pub fn is_known(channel: &str) -> bool {
    spec(channel).is_some()
}

/// 需要回包或仅触发的请求通道（不含主进程 -> 渲染层的事件通道）
pub fn is_request(channel: &str) -> bool {
    matches!(spec(channel), Some(item) if item.kind != ChannelKind::Event)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_channel_count_matches_generated_total() {
        let requests = CHANNELS
            .iter()
            .filter(|i| i.kind != ChannelKind::Event)
            .count();
        assert_eq!(requests, REQUEST_COUNT, "请求通道数量与契约不一致");
    }

    #[test]
    fn event_channel_count_matches_generated_total() {
        let events = CHANNELS
            .iter()
            .filter(|i| i.kind == ChannelKind::Event)
            .count();
        assert_eq!(events, EVENT_COUNT, "事件通道数量与契约不一致");
    }

    #[test]
    fn every_request_channel_is_looked_up() {
        for item in CHANNELS.iter().filter(|i| i.kind != ChannelKind::Event) {
            assert!(
                is_request(item.channel),
                "{} 应被识别为请求通道",
                item.channel
            );
        }
    }

    #[test]
    fn unknown_channel_is_rejected() {
        assert!(!is_known("not:a-real-channel"));
    }
}
