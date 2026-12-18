import { basename } from 'path'
import { Md5 } from 'ts-md5/dist/md5'

export const PERSISTED_STATE_VERSION = 1

export interface FileStatSnapshot {
	mtime?: number
	size?: number
}

export interface MediaDependency extends FileStatSnapshot {
	path: string
}

export interface FileHashRecord extends FileStatSnapshot {
	content_hash: string
	fingerprint: string
	media_dependencies?: MediaDependency[]
}

export function stableSerialize(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map(stableSerialize).join(',')}]`
	}
	if (value instanceof Set) {
		return stableSerialize([...value].sort())
	}
	if (value instanceof RegExp) {
		return JSON.stringify({ source: value.source, flags: value.flags })
	}
	if (value && typeof value === 'object') {
		const record = value as Record<string, unknown>
		return `{${Object.keys(record).sort().map(key => `${JSON.stringify(key)}:${stableSerialize(record[key])}`).join(',')}}`
	}
	return JSON.stringify(value)
}

export function buildCacheFingerprint(settings: Record<string, unknown>, fieldsDict: Record<string, string[]>): string {
	return stableSerialize({
		parser_version: 2,
		fields_dict: fieldsDict,
		settings: {
			CUSTOM_REGEXPS: settings.CUSTOM_REGEXPS,
			FILE_LINK_FIELDS: settings.FILE_LINK_FIELDS,
			CONTEXT_FIELDS: settings.CONTEXT_FIELDS,
			FOLDER_DECKS: settings.FOLDER_DECKS,
			FOLDER_TAGS: settings.FOLDER_TAGS,
			Defaults: settings.Defaults,
			Syntax: settings.Syntax,
			IGNORED_FILE_GLOBS: settings.IGNORED_FILE_GLOBS,
		},
	})
}

export function shouldScanFile(
	filePath: string,
	currentHash: string,
	fileHashes: Record<string, string | FileHashRecord>,
	fingerprint: string
): boolean {
	if (!Object.prototype.hasOwnProperty.call(fileHashes, filePath)) {
		return true
	}
	const cached = fileHashes[filePath]
	if (!cached || typeof cached !== 'object') {
		return true
	}
	return currentHash !== cached.content_hash || fingerprint !== cached.fingerprint
}

export function shouldRescanMediaDependencies(
	dependencies: MediaDependency[] | undefined,
	resolveFile: (path: string) => { stat?: FileStatSnapshot } | null
): boolean {
	if (!Array.isArray(dependencies) || dependencies.length === 0) {
		return false
	}
	return dependencies.some(dependency => {
		const file = dependency?.path ? resolveFile(dependency.path) : null
		return !file?.stat || file.stat.mtime !== dependency.mtime || file.stat.size !== dependency.size
	})
}

export function mediaDestinationName(sourcePath: string): string {
	const normalizedPath = sourcePath.replace(/\\/g, '/').toLowerCase()
	return `${Md5.hashStr(normalizedPath).slice(0, 8)}-${basename(sourcePath)}`
}

export function mediaCacheKey(sourcePath: string, stat?: FileStatSnapshot): string {
	return `${sourcePath.replace(/\\/g, '/')}|${stat?.mtime ?? ''}|${stat?.size ?? ''}`
}

export function isMarkdownFile(file: { extension?: string; path?: string } | null | undefined): boolean {
	return Boolean(file && ((file.extension && file.extension.toLowerCase() === 'md') || /\.md$/i.test(file.path || '')))
}

export function buildNonEmptyMultiActions(actions: any[]): any[] {
	return actions.filter(action => {
		if (Array.isArray(action)) return action.length > 0
		if (Array.isArray(action?.params?.actions)) return action.params.actions.length > 0
		if (action?.action === 'changeDeck') return Array.isArray(action.params?.cards) && action.params.cards.length > 0
		if (Array.isArray(action?.params?.notes) || Array.isArray(action?.params?.cards)) {
			return (action.params.notes || action.params.cards).length > 0
		}
		return Boolean(action?.action)
	})
}

export function actionHasFailure(action: any): boolean {
	if (Array.isArray(action)) return action.some(actionHasFailure)
	if (!action || typeof action !== 'object') return false
	return Boolean(action.error) || (Array.isArray(action.result) && actionHasFailure(action.result))
}

export function assertSuccessfulMultiActions(actions: any, operation: string): any {
	const failures: string[] = []
	const visit = (action: any, path: string): void => {
		if (Array.isArray(action)) {
			action.forEach((child, index) => visit(child, `${path}[${index}]`))
			return
		}
		if (!action || typeof action !== 'object') return
		if (action.error) failures.push(`${path}: ${action.error}`)
		if (Array.isArray(action.result)) visit(action.result, path)
	}
	visit(actions, operation)
	if (failures.length) throw new Error(failures.join('; '))
	return actions
}

function isRecord(value: unknown): value is Record<string, any> {
	return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function normalizePersistedState(currentData: unknown) {
	const source = isRecord(currentData) ? currentData : {}
	const settings = isRecord(source.settings) ? source.settings : null
	const hasAddedMedia = Array.isArray(source['Added Media'])
	const hasFileHashes = isRecord(source['File Hashes'])
	const hasFieldsDict = isRecord(source.fields_dict)
	const hasManagedTags = Array.isArray(source['Plugin Managed Tags'])
	const knownKeys = new Set(['schema_version', 'settings', 'Added Media', 'File Hashes', 'fields_dict', 'Plugin Managed Tags'])
	const extraData: Record<string, unknown> = {}
	for (const [key, value] of Object.entries(source)) {
		if (!knownKeys.has(key)) extraData[key] = value
	}
	return {
		schema_version: PERSISTED_STATE_VERSION,
		settings,
		'Added Media': hasAddedMedia ? source['Added Media'] : [],
		'File Hashes': hasFileHashes ? source['File Hashes'] : {},
		fields_dict: hasFieldsDict ? source.fields_dict : {},
		'Plugin Managed Tags': hasManagedTags ? source['Plugin Managed Tags'] : [],
		extra_data: extraData,
		needs_save: source.schema_version !== PERSISTED_STATE_VERSION || !settings || !hasAddedMedia || !hasFileHashes || !hasFieldsDict || !hasManagedTags,
	}
}
