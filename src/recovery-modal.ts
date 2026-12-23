import { Modal, Notice, Setting } from "obsidian";
import type GdsyncPlugin from "./main";
import type { RecoveryPlan } from "./pending-recovery";

/** Uses Obsidian's existing focus, Escape, and close-button behavior. */
export class RecoveryModal extends Modal {
	private cancelled = false;
	constructor(private plugin: GdsyncPlugin) { super(plugin.app); }
	onOpen(): void {
		this.setTitle("未送信ファイルの一括対処");
		this.contentEl.createEl("p", { text: "未送信ファイルとDrive上の対応を確認します。診断でも処理中でも他端末の編集内容を照合し、ドライブ版と端末版を退避してから修復します。一時停止中も利用できます。" });
		new Setting(this.contentEl).addButton(button => button.setButtonText("未送信を診断").setCta().onClick(async () => {
			button.setDisabled(true);
			const progress = this.contentEl.createEl("p", { attr: { role: "status", "aria-live": "polite" } });
			try {
				const plan = await this.plugin.engine.inspectPendingRecovery(text => { progress.setText(text); return !this.cancelled; });
				if (!this.cancelled) this.showPlan(plan);
			} catch (e) { progress.setText(String(e)); button.setDisabled(false); }
		}));
	}
	private showPlan(plan: RecoveryPlan): void {
		this.contentEl.empty();
		const repairs = plan.rows.filter(row => row.ready && row.action === "restore-empty-drive");
		const selected = new Set(plan.rows.filter(row => row.ready && row.action !== "restore-empty-drive" &&
			(row.localBytes === 0 || row.localMd5 === row.remote?.md5Checksum)).map(row => row.rel));
		let allowDriveRepair = false;
		let refreshButton = () => {};
		const review = plan.rows.filter(row => row.ready && row.action !== "restore-empty-drive" && !selected.has(row.rel)).length;
		this.contentEl.createEl("p", { text: `未送信 ${plan.rows.length} 件 / 初期選択 ${selected.size} 件 / 個別確認 ${review} 件 / 空のDrive修復 ${repairs.length} 件 / 保留 ${plan.rows.filter(row => !row.ready).length} 件` });
		this.contentEl.createEl("p", { text: "空ファイル・内容一致の項目を初期選択しました。異なる内容は個別に選択できます。処理前に両方の内容を退避します。別名を復旧用コピーとして保持する項目は端末の内容をそのまま残します。" });
		const controls: Array<{ setDisabled(value: boolean): unknown }> = [];
		const repairToggles: Array<{ rel: string; toggle: { setValue(value: boolean): unknown; setDisabled(value: boolean): unknown } }> = [];
		if (repairs.length) new Setting(this.contentEl)
			.setName(`空のDrive ${repairs.length} 件の復元を含める（送信あり）`)
			.setDesc("照合表と現在のローカル内容が一致し、Drive側が現在も空のものだけを復元します。")
			.addToggle(toggle => {
				controls.push(toggle);
				toggle.setValue(false).onChange(value => {
					allowDriveRepair = value;
					for (const repair of repairs) { if (value) selected.add(repair.rel); else selected.delete(repair.rel); }
					for (const item of repairToggles) { item.toggle.setValue(value); item.toggle.setDisabled(!value); }
					refreshButton();
				});
			});
		const actions = new Setting(this.contentEl);
		const progress = this.contentEl.createEl("p", { attr: { role: "status", "aria-live": "polite" } });
		const list = this.contentEl.createDiv({ cls: "gdsync-recovery-list" });
		actions.addButton(button => {
			const update = () => button.setButtonText(`退避して処理（${selected.size}件・送信 ${repairs.filter(row => selected.has(row.rel)).length}件）`).setDisabled(selected.size === 0);
			refreshButton = update;
			update();
			button.setCta().onClick(async () => {
				button.setDisabled(true);
				for (const control of controls) control.setDisabled(true);
				try {
					const result = await this.plugin.engine.restorePendingFromDrive(plan, [...selected], text => { progress.setText(text); return !this.cancelled; }, allowDriveRepair);
					if (this.cancelled) { new Notice(`GDSync: 処理完了 ${result.restored.length} 件 / 保留 ${result.skipped.length} 件。退避: ${result.backup}`, 15000); return; }
					this.contentEl.empty();
					this.contentEl.createEl("p", { text: `処理完了 ${result.restored.length} 件 / 選択分の保留 ${result.skipped.length} 件 / 現在の未送信 ${this.plugin.index.dirtyPaths().length} 件` });
					this.contentEl.createEl("p", { text: `退避先（Vault内）: ${result.backup}` });
					for (const reason of result.skipped) this.contentEl.createEl("p", { text: reason });
					this.contentEl.createEl("p", { text: "実行しなかった項目と競合コピーは残っています。必要に応じてもう一度診断してください。" });
				} catch (e) {
					progress.setText(String(e));
					// Require a new diagnosis after partial failure rather than reusing a stale plan.
				}
			});
			for (const row of plan.rows) {
				const setting = new Setting(list).setName(this.plugin.engine.toVault(row.rel))
					.setDesc(`ローカル ${row.localBytes} バイト / Drive ${row.remoteBytes ?? "不明"} バイト — ${row.reason}`);
				if (row.ready) setting.addToggle(toggle => {
					controls.push(toggle);
					if (row.action === "restore-empty-drive") repairToggles.push({ rel: row.rel, toggle });
					toggle.setValue(selected.has(row.rel)).setDisabled(row.action === "restore-empty-drive")
						.setTooltip(`${row.rel} を処理`).onChange(value => {
						if (value) selected.add(row.rel); else selected.delete(row.rel);
						update();
					});
				});
			}
		});
	}
	onClose(): void { this.cancelled = true; this.contentEl.empty(); }
}
