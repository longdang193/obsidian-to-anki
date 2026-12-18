import { Notice, Plugin, addIcon, TAbstractFile, TFile, TFolder } from 'obsidian'
import * as AnkiConnect from './src/anki'
import { PluginSettings, ParsedSettings } from './src/interfaces/settings-interface'
import { DEFAULT_IGNORED_FILE_GLOBS, SettingsTab } from './src/settings'
import { ANKI_ICON } from './src/constants'
import { settingToData } from './src/setting-to-data'
import { FileManager } from './src/files-manager'
import { FileHashRecord, isMarkdownFile, normalizePersistedState, PERSISTED_STATE_VERSION, stableSerialize } from './src/sync-state'
import { assertSuccessfulMultiActions, buildNonEmptyMultiActions, mediaCacheKey, mediaDestinationName, shouldRescanMediaDependencies, shouldScanFile } from './src/sync-state'
import { buildUpdateFields } from './src/partial-field-sync'
import { AllFile } from './src/file'
import { InlineNote, Note, RegexNote } from './src/note'

type AddedMediaRecord = { key: string, source_path: string, fingerprint: string, destination: string }

function buildModelFieldRequests(noteTypes: string[]): AnkiConnect.AnkiConnectRequest[] {
	return noteTypes.map(noteType => ({ action: 'modelFieldNames', version: 6, params: { modelName: noteType } }))
}

function mapModelFieldResponses(
	noteTypes: string[],
	responses: Array<{ error: string | null, result: string[] }>
): Record<string, string[]> {
	if (responses.length !== noteTypes.length) throw new Error('AnkiConnect returned an incomplete model field response.')
	const result: Record<string, string[]> = {}
	responses.forEach((response, index) => {
		if (response?.error) throw new Error(response.error)
		if (!response || !Array.isArray(response.result)) throw new Error('AnkiConnect returned an invalid model field response.')
		result[noteTypes[index]] = response.result
	})
	return result
}

export default class MyPlugin extends Plugin {

	declare settings: PluginSettings
	note_types: Array<string>
	fields_dict: Record<string, string[]>
	added_media: Array<string | AddedMediaRecord>
	file_hashes: Record<string, string | FileHashRecord>
	plugin_managed_tags: string[] = []
	persisted_extra_data: Record<string, unknown> = {}
	scan_promise: Promise<void> | null = null
	scan_requested: boolean = false
	schedule_id: number | null = null

	getDefaultSettings(): PluginSettings {
		let settings: PluginSettings = {
			CUSTOM_REGEXPS: {},
			FILE_LINK_FIELDS: {},
			CONTEXT_FIELDS: {},
			FOLDER_DECKS: {},
			FOLDER_TAGS: {},
			Syntax: {
				"Begin Note": "START",
				"End Note": "END",
				"Begin Inline Note": "STARTI",
				"End Inline Note": "ENDI",
				"Target Deck Line": "TARGET DECK",
				"File Tags Line": "FILE TAGS",
				"Delete Note Line": "DELETE",
				"Frozen Fields Line": "FROZEN"
			},
			Defaults: {
				"Scan Directory": "",
				"Tag": "Obsidian_to_Anki",
				"Deck": "Default",
				"Scheduling Interval": 0,
				"Add File Link": false,
				"Add Context": false,
				"CurlyCloze": false,
				"CurlyCloze - Highlights to Clozes": false,
				"ID Comments": true,
				"Add Obsidian Tags": false,
			},
			IGNORED_FILE_GLOBS: DEFAULT_IGNORED_FILE_GLOBS,
		}
		return settings
	}

	async generateFieldsDict(noteTypes: string[] = this.note_types): Promise<Record<string, string[]>> {
		if (!noteTypes.length) return {}
		const actions = buildModelFieldRequests(noteTypes)
		const responses = await AnkiConnect.invoke('multi', { actions }) as Array<{ error: string | null, result: string[] }>
		return mapModelFieldResponses(noteTypes, responses)
	}

	private async refreshAnkiModels(models: string[]): Promise<boolean> {
		const fields = await this.generateFieldsDict(models)
		const changed = stableSerialize(fields) !== stableSerialize(this.fields_dict)
		this.fields_dict = fields
		this.note_types = models
		this.regenerateSettingsRegexps()
		for (const model of models) {
			if (fields[model]?.length && !this.settings.FILE_LINK_FIELDS[model]) {
				this.settings.FILE_LINK_FIELDS[model] = fields[model][0]
			}
		}
		return changed
	}

	async saveDefault(): Promise<void> {
		const default_sets = this.getDefaultSettings()
		await this.saveData(
			{
				schema_version: PERSISTED_STATE_VERSION,
				settings: default_sets,
				"Added Media": [],
				"File Hashes": {},
				fields_dict: this.fields_dict || {},
				"Plugin Managed Tags": []
			}
		)
	}

	async loadPersistedState() {
		const normalized = normalizePersistedState(await this.loadData())
		if (normalized.settings === null) {
			return { ...normalized, settings: this.getDefaultSettings(), needs_save: true }
		}
		return normalized
	}

	async loadSettings(): Promise<PluginSettings> {
		const state = await this.loadPersistedState()
		this.persisted_extra_data = state.extra_data
		return state.settings as PluginSettings
	}

	async loadAddedMedia(): Promise<Array<string | AddedMediaRecord>> {
		return (await this.loadPersistedState())["Added Media"]
	}

	async loadFileHashes(): Promise<Record<string, string | FileHashRecord>> {
		return (await this.loadPersistedState())["File Hashes"]
	}

	async loadFieldsDict(): Promise<Record<string, string[]>> {
		return (await this.loadPersistedState()).fields_dict
	}

	async saveAllData(): Promise<void> {
		await this.saveData(
				{
					...this.persisted_extra_data,
					schema_version: PERSISTED_STATE_VERSION,
					settings: this.settings,
					"Added Media": this.added_media,
					"File Hashes": this.file_hashes,
					fields_dict: this.fields_dict,
					"Plugin Managed Tags": this.plugin_managed_tags || []
				}
		)
	}

	regenerateSettingsRegexps() {
		let regexp_section = this.settings["CUSTOM_REGEXPS"]
		// For new note types
		for (let note_type of this.note_types) {
			this.settings["CUSTOM_REGEXPS"][note_type] = regexp_section.hasOwnProperty(note_type) ? regexp_section[note_type] : ""
		}
		// Removing old note types
		for (let note_type of Object.keys(this.settings["CUSTOM_REGEXPS"])) {
			if (!this.note_types.includes(note_type)) {
				delete this.settings["CUSTOM_REGEXPS"][note_type]
			}
		}
	}

	getAllTFilesInFolder(folder: TFolder): TFile[] {
		const files: TFile[] = []
		const stack: TAbstractFile[] = [folder]
		while (stack.length) {
			const current = stack.pop()
			if (current instanceof TFile && isMarkdownFile(current)) files.push(current)
			else if (current instanceof TFolder) {
				for (let index = current.children.length - 1; index >= 0; index--) {
					stack.push(current.children[index])
				}
			}
		}
		return files
	}

	async scanVault() {
		if (this.scan_promise) {
			this.scan_requested = true
			return this.scan_promise
		}
		this.scan_promise = (async () => {
			let first_error: unknown = null
			do {
				this.scan_requested = false
				try {
					await this.scanVaultOnce()
				} catch (error) {
					first_error ||= error
					console.error('Vault scan failed; no cache state was committed.', error)
				}
			} while (this.scan_requested)
			if (first_error) throw first_error
		})()
		try {
			return await this.scan_promise
		} finally {
			this.scan_promise = null
			this.scan_requested = false
		}
	}

	async scanVaultOnce() {
		new Notice('Scanning vault, check console for details...');
		console.info("Checking connection to Anki...")
		let modelsChanged = false
		try {
			const models = await AnkiConnect.invoke('modelNames')
			if (!Array.isArray(models) || !models.every(model => typeof model === 'string')) {
				throw new Error('AnkiConnect returned invalid model names.')
			}
			const savedModels = Object.keys(this.fields_dict)
			if (models.length && (models.length !== savedModels.length || models.some(model => !this.fields_dict[model]?.length))) {
				modelsChanged = await this.refreshAnkiModels(models)
			}
		}
		catch(e) {
			console.error("Anki connection check failed.", e)
			new Notice("Error, couldn't connect to Anki! Check console for error message.")
			return
		}
		console.info("Anki connection check succeeded.")
		new Notice("Successfully connected to Anki! This could take a few minutes - please don't close Anki until the plugin is finished")
		const data: ParsedSettings = await settingToData(this.app, this.settings, this.fields_dict)
		data.plugin_managed_tags = this.plugin_managed_tags || []
		const scanPath = this.settings.Defaults["Scan Directory"]
		let manager: FileManager
		if (scanPath) {
			const scanDir = this.app.vault.getAbstractFileByPath(scanPath)
			let markdownFiles: TFile[]
			if (scanDir instanceof TFolder) {
				console.info("Using custom scan directory: " + scanDir.path)
				markdownFiles = this.getAllTFilesInFolder(scanDir);
			} else {
				console.error("Vault scan aborted: invalid scan directory", scanPath)
				new Notice("Error: incorrect path for scan directory " + scanPath)
				return
			}
			manager = new FileManager(this.app, data, markdownFiles, this.file_hashes, this.added_media)
		} else {
			manager = new FileManager(this.app, data, this.app.vault.getMarkdownFiles(), this.file_hashes, this.added_media);
		}
		
		await manager.initialiseFiles()
		await manager.requests_1()
		const hashes = manager.getHashes()
		if (modelsChanged || Object.keys(hashes).length || manager.work_items.length) {
			this.added_media = manager.getAddedMedia()
			this.plugin_managed_tags = manager.getManagedTags()
			Object.assign(this.file_hashes, hashes)
			await this.saveAllData()
		}
		new Notice("Vault scan finished. Check the console for any sync errors.")
		console.info("Vault sync completed.")
	}

	configureSchedule() {
		if (this.schedule_id != null) {
			window.clearInterval(this.schedule_id)
			this.schedule_id = null
		}
		const minutes = Number(this.settings?.Defaults?.["Scheduling Interval"] || 0)
		const delay = minutes * 60_000
		if (Number.isFinite(delay) && delay >= 1 && delay <= 2_147_483_647) {
			this.schedule_id = window.setInterval(() => this.runScheduledScan(), delay)
			this.registerInterval(this.schedule_id)
		}
	}

	async runScheduledScan() {
		// Timer ticks should not keep a long-running scan in a permanent rerun loop.
		if (this.scan_promise) return
		try {
			await this.scanVault()
		} catch (error) {
			console.error('Scheduled vault scan failed.', error)
		}
	}

	async onload() {
		console.log('loading Obsidian_to_Anki...');
		addIcon('anki', ANKI_ICON)

		let persisted_state
		try {
			persisted_state = await this.loadPersistedState()
			this.settings = persisted_state.settings as PluginSettings
			this.added_media = persisted_state["Added Media"]
			this.file_hashes = persisted_state["File Hashes"]
			this.fields_dict = persisted_state.fields_dict
			this.persisted_extra_data = persisted_state.extra_data
			this.plugin_managed_tags = persisted_state["Plugin Managed Tags"]
		}
		catch(error) {
			new Notice("Couldn't load plugin settings! Check console for error message.")
			console.error(error)
			return
		}

		this.note_types = Object.keys(this.settings.CUSTOM_REGEXPS)
		let modelsChanged = false
		try {
			const models = await AnkiConnect.invoke('modelNames')
			if (Array.isArray(models) && models.length && models.every(model => typeof model === 'string')) {
				modelsChanged = await this.refreshAnkiModels(models)
			}
		} catch (error) {
			console.warn("Couldn't refresh Anki models on load; using saved fields.", error)
		}

		this.addSettingTab(new SettingsTab(this.app, this));

		this.addRibbonIcon('anki', 'Obsidian_to_Anki - Scan Vault', async () => {
			await this.scanVault()
		})

		this.addCommand({
			id: 'anki-scan-vault',
			name: 'Scan Vault',
			callback: async () => {
			 	await this.scanVault()
			 }
		})
		this.configureSchedule()
		if (modelsChanged || persisted_state.needs_save) await this.saveAllData()
	}

	async onunload() {
		console.log("Saving settings for Obsidian_to_Anki...")
		await this.saveAllData()
		console.log('unloading Obsidian_to_Anki...');
	}
}

Object.assign(MyPlugin, {
	AllFile,
	FileManager,
	InlineNote,
	Note,
	RegexNote,
	assertSuccessfulMultiActions,
	buildModelFieldRequests,
	buildNonEmptyMultiActions,
	buildUpdateFields,
	mapModelFieldResponses,
	mediaCacheKey,
	mediaDestinationName,
	isMarkdownFile,
	normalizePersistedState,
	shouldRescanMediaDependencies,
	shouldScanFile,
})
