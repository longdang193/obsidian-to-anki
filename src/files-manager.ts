/*Class for managing a list of files, and their Anki requests.*/
import { ParsedSettings, FileData } from './interfaces/settings-interface'
import { App, TFile, TFolder, TAbstractFile, CachedMetadata, FileSystemAdapter, Notice } from 'obsidian'
import { AllFile } from './file'
import * as AnkiConnect from './anki'
import { AnkiConnectNote } from './interfaces/note-interface'
import multimatch from "multimatch"
import { FileHashRecord, actionHasFailure, buildNonEmptyMultiActions, isMarkdownFile, mediaCacheKey, mediaDestinationName, shouldRescanMediaDependencies, shouldScanFile } from './sync-state'

interface WorkItem {
    sourceFile: TFile
    ownFile: AllFile
    mediaChanged: boolean
}

interface AddedMediaRecord {
    key: string
    source_path: string
    fingerprint: string
    destination: string
}
interface PendingMediaAction {
    owners: WorkItem[]
    record: AddedMediaRecord
}

interface AddNoteResult {
    error: string | null
    result: unknown
}

interface RecoveryNoteInfo {
    noteId: number
    modelName: string
    tags: string[]
    fields: Record<string, { value: string }>
}

const isNoteId = (id: unknown): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0
const normalizeField = (value: string): string => value.replace(/\r\n?/g, '\n').trim()

function fieldSignature(fields: Record<string, string>): string {
    return JSON.stringify(Object.keys(fields).sort().map(name => [name, normalizeField(fields[name])]))
}

export class FileManager {
    app: App
    data: ParsedSettings
    files: TFile[]
    ownFiles: Array<AllFile>
    file_hashes: Record<string, string | FileHashRecord>
    requests_1_result: any
    added_media_set: Set<string>
    added_media_records: Map<string, AddedMediaRecord>
    pending_media_actions: PendingMediaAction[]
    work_items: WorkItem[]
    unchanged_hashes: Record<string, FileHashRecord> = Object.create(null)
    managed_tags_set: Set<string>

    constructor(app: App, data:ParsedSettings, files: TFile[], file_hashes: Record<string, string | FileHashRecord>, added_media: Array<string | AddedMediaRecord>) {
        this.app = app
        this.data = data

        this.files = this.findFilesThatAreNotIgnored(files.filter(file => isMarkdownFile(file)), data);

        this.ownFiles = []
        this.file_hashes = file_hashes
        this.added_media_records = new Map()
        for (const record of added_media || []) {
            if (record && typeof record === 'object' && record.key && record.source_path) this.added_media_records.set(record.key, record)
        }
        this.added_media_set = new Set(this.added_media_records.keys())
        this.pending_media_actions = []
        this.work_items = []
        this.managed_tags_set = new Set(data.plugin_managed_tags || [])
    }
    getUrl(file: TFile): string {
        return "obsidian://open?vault=" + encodeURIComponent(this.data.vault_name) + String.raw`&file=` + encodeURIComponent(file.path)
    }

    findFilesThatAreNotIgnored(files:TFile[], data:ParsedSettings):TFile[]{
        let ignoredFiles = []
        ignoredFiles = multimatch(files.map(file => file.path), data.ignored_file_globs)

        const ignoredFileSet = new Set(ignoredFiles)
        let notIgnoredFiles = files.filter(file => !ignoredFileSet.has(file.path))
        return notIgnoredFiles;
    }

    getFolderPathList(file: TFile): TFolder[] {
        let result: TFolder[] = []
        let abstractFile: TAbstractFile = file
        while (abstractFile && abstractFile.hasOwnProperty('parent')) {
            result.push(abstractFile.parent)
            abstractFile = abstractFile.parent
        }
        result.pop() // Removes top-level vault
        return result
    }

    getDefaultDeck(file: TFile, folder_path_list: TFolder[]): string {
        let folder_decks = this.data.folder_decks
        for (let folder of folder_path_list) {
            // Loops over them from innermost folder
            if (folder_decks[folder.path]) {
                return folder_decks[folder.path]
            }
        }
        // If no decks specified
        return this.data.template.deckName
    }

    getDefaultTags(file: TFile, folder_path_list: TFolder[]): string[] {
        let folder_tags = this.data.folder_tags
        let tags_list: string[] = []
        for (let folder of folder_path_list) {
            // Loops over them from innermost folder
            if (folder_tags[folder.path]) {
                tags_list.push(...folder_tags[folder.path].split(" "))
            }
        }
        tags_list.push(...this.data.template.tags)
        return tags_list
    }

    dataToFileData(file: TFile): FileData {
        const folder_path_list: TFolder[] = this.getFolderPathList(file)
        let result: FileData = { ...this.data, template: { ...this.data.template } }
        result.template.deckName = this.getDefaultDeck(file, folder_path_list)
        result.template.tags = this.getDefaultTags(file, folder_path_list)
        return result
    }

    async genAllFiles() {
        this.work_items = []
        this.unchanged_hashes = Object.create(null)
        for (let file of this.files) {
            const cached = this.file_hashes[file.path]
            const mediaChanged = Boolean(cached && typeof cached === 'object' && shouldRescanMediaDependencies(cached.media_dependencies, path => this.app.vault.getAbstractFileByPath(path) as any))
            if (cached && typeof cached === 'object' && file.stat && !mediaChanged && cached.fingerprint === this.data.cache_fingerprint && cached.mtime === file.stat.mtime && cached.size === file.stat.size) continue
            try {
                const stat = file.stat ? { ...file.stat } : undefined
                const content: string = await this.app.vault.read(file)
                const cache: CachedMetadata = this.app.metadataCache.getCache(file.path)
                if (!cache) {
                    console.warn(`Metadata is not ready for ${file.path}; leaving it retryable.`)
                    continue
                }
                const file_data = this.dataToFileData(file)
                const mediaNameForPath = (mediaPath: string) => {
                    const mediaFile = this.app.metadataCache.getFirstLinkpathDest(mediaPath, file.path)
                    return mediaDestinationName(mediaFile?.path || mediaPath)
                }
                const ownFile = new AllFile(content, file.path, this.data.add_file_link ? this.getUrl(file) : "", file_data, cache, stat, mediaNameForPath)
                this.work_items.push({ sourceFile: file, ownFile, mediaChanged })
            } catch (error) {
                console.error(`Failed to read ${file.path}; leaving it retryable.`, error)
            }
        }
        this.ownFiles = this.work_items.map(item => item.ownFile)
        this.files = this.work_items.map(item => item.sourceFile)
    }

    async initialiseFiles() {
        await this.genAllFiles()
        const candidates = this.work_items.filter(({ ownFile: file, mediaChanged }) => {
            if (mediaChanged || shouldScanFile(file.path, file.getHash(), this.file_hashes, this.data.cache_fingerprint)) return true
            const cached = this.file_hashes[file.path]
            if (cached && typeof cached === 'object' && file.stat) {
                this.unchanged_hashes[file.path] = { ...cached, mtime: file.stat.mtime, size: file.stat.size }
            }
            return false
        })
        if (candidates.length) {
            // Validate before the parser uses this set to decide an existing ID is stale.
            const ids = await AnkiConnect.invoke('findNotes', { query: '' })
            if (!Array.isArray(ids) || !ids.every(id => Number.isSafeInteger(id) && id > 0)) {
                throw new Error('AnkiConnect returned invalid note IDs; no notes were changed.')
            }
            const existingIds = new Set<number>(ids)
            for (const { ownFile } of candidates) ownFile.data.EXISTING_IDS = existingIds
        }
        const changed: WorkItem[] = []
        for (const workItem of candidates) {
            const file = workItem.ownFile
            console.info("Scanning ", file.path, "as it's changed or new.")
            try {
                file.scanFile()
                changed.push(workItem)
            } catch (error) {
                console.error(`Failed to parse ${file.path}; leaving it retryable.`, error)
            }
        }
        this.work_items = changed
        this.ownFiles = changed.map(item => item.ownFile)
        this.files = changed.map(item => item.sourceFile)
    }

    async requests_1() {
        const allWorkItems = this.work_items
        try {
            for (let start = 0; start < allWorkItems.length; start += 50) {
                this.work_items = allWorkItems.slice(start, start + 50)
                this.ownFiles = this.work_items.map(item => item.ownFile)
                this.files = this.work_items.map(item => item.sourceFile)
                await this.requests_1_batch()
            }
        } finally {
            this.work_items = allWorkItems
            this.ownFiles = allWorkItems.map(item => item.ownFile)
            this.files = allWorkItems.map(item => item.sourceFile)
        }
    }

    private addRequestGroup(
        requests: AnkiConnect.AnkiConnectRequest[],
        groups: Map<string, { position: number, owners: any[] }>,
        operation: string,
        actions: AnkiConnect.AnkiConnectRequest[],
        owners: any[]
    ) {
        const nonEmptyActions = buildNonEmptyMultiActions(actions)
        if (!nonEmptyActions.length) return
        const nonEmptyOwners = actions.reduce((result: any[], action, index) => {
            if (buildNonEmptyMultiActions([action]).length) result.push(owners[index])
            return result
        }, [])
        groups.set(operation, { position: requests.length, owners: nonEmptyOwners })
        requests.push(AnkiConnect.multi(nonEmptyActions))
    }

    async requests_1_batch() {
        const requests: AnkiConnect.AnkiConnectRequest[] = []
        const groups = new Map<string, { position: number, owners: any[] }>()
        const items = this.work_items
        this.pending_media_actions = []
        const mediaActions: AnkiConnect.AnkiConnectRequest[] = []
        const pendingByKey = new Map<string, PendingMediaAction>()
        for (const workItem of items) {
            for (const mediaLink of workItem.ownFile.formatter.detectedMedia) {
                const dataFile = this.app.metadataCache.getFirstLinkpathDest(mediaLink, workItem.ownFile.path)
                if (!dataFile) {
                    this.markFileFailure(workItem.ownFile, 'storeMediaFile', `Cannot locate ${mediaLink}`)
                    continue
                }
                const key = mediaCacheKey(dataFile.path, dataFile.stat)
                if (this.added_media_set.has(key)) continue
                const pending = pendingByKey.get(key)
                if (pending) {
                    pending.owners.push(workItem)
                    continue
                }
                const destination = mediaDestinationName(dataFile.path)
                const record = { key, source_path: dataFile.path, fingerprint: key, destination }
                const adapter = this.app.vault.adapter as FileSystemAdapter
                if (typeof adapter.getFullPath !== 'function') {
                    this.markFileFailure(workItem.ownFile, 'storeMediaFile', 'Media uploads require a desktop vault adapter')
                    continue
                }
                const upload = { owners: [workItem], record }
                pendingByKey.set(key, upload)
                this.pending_media_actions.push(upload)
                mediaActions.push(AnkiConnect.storeMediaFileByPath(destination, adapter.getFullPath(dataFile.path)))
            }
        }
        // Do not write notes already known to reference unresolved local media.
        const ready = items.filter(item => !item.ownFile.sync_failed)
        const group = (operation: string, method: (file: AllFile) => AnkiConnect.AnkiConnectRequest) => {
            this.addRequestGroup(requests, groups, operation, ready.map(item => method(item.ownFile)), ready)
        }
        if (mediaActions.length) {
            groups.set('storeMediaFile', { position: requests.length, owners: this.pending_media_actions })
            requests.push(AnkiConnect.multi(mediaActions))
        }
        group('createDeck', file => file.getCreateDecks())
        group('addNote', file => file.getAddNotes())
        group('notesInfo', file => file.getNoteInfo())
        group('updateNoteFields', file => file.getUpdateFields())
        group('deleteNotes', file => file.getDeleteNotes())
        const responses = requests.length
            ? AnkiConnect.validateMultiResults(requests, await AnkiConnect.invoke('multi', { actions: requests }))
            : []
        const result: Record<string, any> = {}
        for (const [operation, item] of groups) result[operation] = { response: responses[item.position], owners: item.owners }
        this.requests_1_result = result
        await this.parse_requests_1()
    }

    private markFileFailure(file: AllFile, operation: string, error: unknown) {
        file.sync_failed = true
        file.failed_operations.add(operation)
        console.error(`AnkiConnect ${operation} failed for ${file.path}: ${error}`)
    }

    markFailedFiles(results: any, operation: string, owners: any[] = this.work_items) {
        if (!Array.isArray(results)) return
        results.forEach((result, index) => {
            const errors: string[] = []
            const visit = (item: any) => {
                if (Array.isArray(item)) return item.forEach(visit)
                if (!item || typeof item !== 'object') return
                if (item.error) errors.push(String(item.error))
                if (Array.isArray(item.result)) visit(item.result)
            }
            visit(result)
            const owner = owners[index]?.ownFile || owners[index]
            if (errors.length && owner) this.markFileFailure(owner, operation, errors.join('; '))
        })
    }

    private async loadRecoveryNotes(tag: string): Promise<RecoveryNoteInfo[]> {
        const ids = await AnkiConnect.invoke('findNotes', { query: `tag:${tag}` }) as unknown
        if (!Array.isArray(ids) || !ids.length || !ids.every(isNoteId)) return []
        const notes = await AnkiConnect.invoke('notesInfo', { notes: ids }) as RecoveryNoteInfo[]
        // Incomplete lookup cannot prove uniqueness; do not adopt any note.
        if (!Array.isArray(notes) || notes.length !== ids.length
            || new Set(notes.map(note => note?.noteId)).size !== ids.length
            || !ids.every(id => notes.some(note => note?.noteId === id))) return []
        if (!notes.every(note => Array.isArray(note.tags) && note.tags.includes(tag))) return []
        return notes
    }

    private async recoverDuplicateAddNotes(group: { response: unknown; owners: WorkItem[] }) {
        let fileResponses: unknown[]
        try { fileResponses = AnkiConnect.parse(group.response) } catch { return }
        const reserved = new Set<number>()
        for (const { ownFile } of this.work_items) {
            for (const { identifier } of ownFile.notes_to_edit) if (isNoteId(identifier)) reserved.add(identifier)
            for (const id of ownFile.notes_to_delete) reserved.add(id)
        }
        const parsed: Array<{ file: AllFile; responses: AddNoteResult[] }> = []
        for (const [index, response] of fileResponses.entries()) {
            const file = group.owners[index]?.ownFile
            if (!file) continue
            try {
                const responses = AnkiConnect.parse<AddNoteResult[]>(response)
                parsed.push({ file, responses })
                for (const { error, result } of responses) if (error === null && isNoteId(result)) reserved.add(result)
            } catch { continue }
        }
        for (const { file, responses } of parsed) {
            const duplicates = responses.flatMap(({ error }, index) => /duplicate/i.test(error ?? '') ? [index] : [])
            if (!duplicates.length) continue
            try {
                const candidates = await this.loadRecoveryNotes(file.getRecoveryTag())
                if (!candidates.length) continue
                const signatures = file.all_notes_to_add.map(note => JSON.stringify([note.modelName, fieldSignature(note.fields)]))
                for (const index of duplicates) {
                    const note: AnkiConnectNote | undefined = file.all_notes_to_add[index]
                    const signature = signatures[index]
                    if (!note || signatures.indexOf(signature) !== signatures.lastIndexOf(signature)) continue
                    const expected = Object.entries(note.fields)
                    const matches = candidates.filter(candidate => candidate.modelName === note.modelName
                        && expected.length > 0 && expected.every(([name, value]) => {
                            const actual = candidate.fields?.[name]?.value
                            return typeof actual === 'string' && normalizeField(actual) === normalizeField(value)
                        }))
                    if (matches.length !== 1 || reserved.has(matches[0].noteId)) continue
                    const id = matches[0].noteId
                    responses[index].error = null
                    responses[index].result = id
                    reserved.add(id)
                }
            } catch (error) {
                console.warn(`Could not recover duplicate Anki note for ${file.path}.`, error)
            }
        }
    }

    private async clearRecoveryTags(actions: AnkiConnect.AnkiConnectRequest[]): Promise<void> {
        if (!actions.length) return
        try {
            const results = AnkiConnect.validateMultiResults(actions, await AnkiConnect.invoke('multi', { actions }))
            if (results.some(actionHasFailure)) console.warn('AnkiConnect could not clear every temporary sync recovery tag.')
        } catch (error) {
            // The IDs are already on disk. A leftover recovery tag is safer than replaying a mutation.
            console.warn('AnkiConnect could not clear temporary sync recovery tags.', error)
        }
    }

    async parse_requests_1() {
        const groups = this.requests_1_result || {}
        const groupResult = (operation: string, getOwners = (owner: WorkItem): WorkItem[] => [owner]): any[] => {
            const group = groups[operation]
            if (!group) return []
            try { return AnkiConnect.parse(group.response) }
            catch (error) {
                for (const owner of group.owners.flatMap(getOwners)) this.markFileFailure(owner.ownFile, operation, error)
                return []
            }
        }
        if (groups.addNote) await this.recoverDuplicateAddNotes(groups.addNote)
        const noteIdsByFile = groupResult('addNote')
        const noteInfoByFile = groupResult('notesInfo')
        if (groups.addNote) this.markFailedFiles(noteIdsByFile, 'addNote', groups.addNote.owners)
        if (groups.notesInfo) this.markFailedFiles(noteInfoByFile, 'notesInfo', groups.notesInfo.owners)
        for (const operation of ['createDeck', 'updateNoteFields', 'deleteNotes']) {
            if (groups[operation]) this.markFailedFiles(groupResult(operation), operation, groups[operation].owners)
        }
        const mediaResults = groupResult('storeMediaFile', (upload: unknown) => (upload as PendingMediaAction).owners)
        mediaResults.forEach((response, index) => {
            const { record, owners } = this.pending_media_actions[index]
            if (actionHasFailure(response) || typeof response.result !== 'string'
                || response.result.normalize('NFC') !== record.destination.normalize('NFC')) {
                for (const owner of owners) {
                    this.markFileFailure(owner.ownFile, 'storeMediaFile', response.error || 'Upload did not confirm the requested filename')
                }
            } else {
                this.added_media_records.set(record.key, record)
                this.added_media_set.add(record.key)
            }
        })
        for (let index = 0; index < noteIdsByFile.length; index++) {
            const file: AllFile | undefined = groups.addNote?.owners[index]?.ownFile
            if (!file) continue
            let noteResponses: any[]
            try { noteResponses = AnkiConnect.parse(noteIdsByFile[index]) } catch { continue }
            file.note_ids = noteResponses.map(response => {
                if (response.error !== null) return null
                if (Number.isSafeInteger(response.result) && response.result > 0) return response.result
                this.markFileFailure(file, 'addNote', 'AnkiConnect did not confirm a valid note ID')
                return null
            })
        }
        for (let index = 0; index < noteInfoByFile.length; index++) {
            const file: AllFile | undefined = groups.notesInfo?.owners[index]?.ownFile
            if (!file) continue
            try {
                const noteInfos = AnkiConnect.parse(noteInfoByFile[index]) as any[]
                const cards: number[] = []
                for (const note of noteInfos) {
                    file.existing_fields[note.noteId] = Object.fromEntries(Object.entries(note.fields || {}).map(([name, value]: [string, any]) => [name, value.value]))
                    cards.push(...note.cards)
                }
                file.card_ids = cards
            } catch (error) {
                file.sync_failed = true
                console.error(`Failed to read existing Anki notes for ${file.path}; leaving it retryable.`, error)
            }
        }
        const recoveryCleanup: AnkiConnect.AnkiConnectRequest[] = []
        for (const workItem of this.work_items) {
            const file = workItem.ownFile
            for (const tag of file.managed_tags) this.managed_tags_set.add(tag)
            const candidate = file.sync_failed ? file.getIDsOnlyFile() : (() => { file.writeIDs(); file.removeEmpties(); return file.file })()
            if (candidate === file.original_file) continue
            try {
                let conflict = false
                const replacement = (current: string) => {
                    conflict = current.replace(/\r\n?/g, '\n') !== file.original_file
                    return conflict ? current : candidate
                }
                if (typeof this.app.vault.process === 'function') {
                    await this.app.vault.process(workItem.sourceFile, replacement)
                } else {
                    const next = replacement(await this.app.vault.read(workItem.sourceFile))
                    if (!conflict) await this.app.vault.modify(workItem.sourceFile, next)
                }
                if (conflict) this.markFileFailure(file, 'writeMarkdown', 'File changed during the scan; leaving it retryable.')
                else {
                    const ids = file.note_ids.filter(isNoteId)
                    if (ids.length) recoveryCleanup.push(AnkiConnect.removeTags(ids, file.getRecoveryTag()))
                }
            } catch (error) {
                this.markFileFailure(file, 'writeMarkdown', error)
            }
        }
        await this.clearRecoveryTags(recoveryCleanup)
        await this.requests_2()
    }

    getHashes(): Record<string, FileHashRecord> {
        const result: Record<string, FileHashRecord> = { ...this.unchanged_hashes }
        for (const item of this.work_items) {
            const file = item.ownFile
            if (file.sync_failed) continue
            const mediaDependencies: NonNullable<FileHashRecord['media_dependencies']> = []
            for (const mediaPath of file.formatter.detectedMedia) {
                const mediaFile = this.app.metadataCache.getFirstLinkpathDest(mediaPath, file.path)
                if (mediaFile) mediaDependencies.push({ path: mediaFile.path, mtime: mediaFile.stat?.mtime, size: mediaFile.stat?.size })
            }
            result[file.path] = { content_hash: file.getHash(), fingerprint: file.data.cache_fingerprint, mtime: file.stat?.mtime, size: file.stat?.size, media_dependencies: mediaDependencies }
        }
        return result
    }

    getManagedTags(): string[] { return [...this.managed_tags_set] }
    getAddedMedia(): AddedMediaRecord[] { return [...this.added_media_records.values()] }

    async requests_2(): Promise<void> {
        const requests: AnkiConnect.AnkiConnectRequest[] = []
        const operations: string[] = []
        const owners: any[][] = []
        const addRequest = (operation: string, actions: AnkiConnect.AnkiConnectRequest[], actionOwners: any[] = this.ownFiles) => {
            const nonEmpty = buildNonEmptyMultiActions(actions)
            if (!nonEmpty.length) return
            operations.push(operation)
            const nonEmptyOwners = actions.reduce((result: any[], action, index) => {
                if (buildNonEmptyMultiActions([action]).length) result.push(actionOwners[index])
                return result
            }, [])
            owners.push(nonEmptyOwners)
            requests.push(AnkiConnect.multi(nonEmpty))
        }
        const ready = this.ownFiles.filter(file => !file.sync_failed)
        addRequest('changeDeck', ready.map(file => file.getChangeDecks()), ready)
        const removeActions: AnkiConnect.AnkiConnectRequest[] = []
        const removeOwners: AllFile[] = []
        for (const file of ready) {
            const action = file.getClearTags()
            if (action.params.notes.length) { removeActions.push(action); removeOwners.push(file) }
        }
        addRequest('removeTags', removeActions, removeOwners)
        addRequest('addTags', ready.map(file => file.getAddTags()), ready)
        if (!requests.length) return
        const responses = AnkiConnect.validateMultiResults(requests, await AnkiConnect.invoke('multi', { actions: requests }))
        for (let index = 0; index < operations.length; index++) {
            try { this.markFailedFiles(AnkiConnect.parse(responses[index]), operations[index], owners[index]) }
            catch (error) {
                for (const file of owners[index]) this.markFileFailure(file, operations[index], error)
            }
        }
    }



}
