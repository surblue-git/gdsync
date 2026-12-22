import { t } from "./i18n";
import type { GdsyncSettings, GdsyncIndex } from "./types";

/** Returns the actual stop reason without changing settings or stored data. */
export function syncInactiveReason(
	settings: GdsyncSettings, index: Pick<GdsyncIndex, "rootFolderId" | "mountBase">,
	ready: boolean, migrating: boolean, mobile: boolean, base: string, startupError = ""
): string | null {
	if (!ready) return startupError ? t.syncInitializationFailed(startupError) : t.syncInitializing;
	if (migrating) return t.migrationResume;
	if (!settings.tokens) return t.syncAuthMissing;
	if (!settings.rootFolderId) return t.syncFolderMissing;
	if (settings.mountMode !== "vaultRoot" && !settings.baseFolder) return t.syncBaseMissing;
	if (index.rootFolderId && index.rootFolderId !== settings.rootFolderId) return t.targetChanged;
	if (index.mountBase !== undefined && index.mountBase !== base) return t.targetChanged;
	if (!mobile && !settings.enableOnDesktop) return t.syncDesktopDisabled;
	return null;
}
