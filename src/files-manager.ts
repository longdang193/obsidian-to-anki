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
interface addNoteResponse {
    result: number,
    error: string | null
}

interface notesInfoResponse {
    result: Array<{
        noteId: number,
        modelName: string,
        tags: string[],
        fields: Record<string, {
            order: number,
            value: string
        }>,
        cards: number[]
    }>,
    error: string | null
}

interface Requests1Result {
    0: {
        error: string | null,
        result: Array<{
            result: addNoteResponse[],
            error: string | null
        }>
    },
    1: {
        error: string | null,
        result: notesInfoResponse[]
    },
    2: any,
    3: any,
    4: any

}

function difference<T>(setA: Set<T>, setB: Set<T>): Set<T> {
    let _difference = new Set(setA)
    for (let elem of setB) {
        _difference.delete(elem)
    }
    return _difference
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
    pending_media_actions: Array<{ workItem: WorkItem, record: AddedMediaRecord }>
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
        const group = (operation: string, method: (file: AllFile) => AnkiConnect.AnkiConnectRequest) => {
            this.addRequestGroup(requests, groups, operation, items.map(item => method(item.ownFile)), items)
        }
        group('createDeck', file => file.getCreateDecks())
        group('addNote', file => file.getAddNotes())
        group('notesInfo', file => file.getNoteInfo())
        group('updateNoteFields', file => file.getUpdateFields())
        group('deleteNotes', file => file.getDeleteNotes())

        const mediaActions: AnkiConnect.AnkiConnectRequest[] = []
        for (const workItem of items) {
            for (const mediaLink of workItem.ownFile.formatter.detectedMedia) {
                const dataFile = this.app.metadataCache.getFirstLinkpathDest(mediaLink, workItem.ownFile.path)
                if (!dataFile) {
                    console.warn("Couldn't locate media file ", mediaLink)
                    continue
                }
                const key = mediaCacheKey(dataFile.path, dataFile.stat)
                if (this.added_media_set.has(key)) continue
                const destination = mediaDestinationName(dataFile.path)
                const record = { key, source_path: dataFile.path, fingerprint: key, destination }
                this.pending_media_actions.push({ workItem, record })
                mediaActions.push(AnkiConnect.storeMediaFileByPath(destination, (this.app.vault.adapter as FileSystemAdapter).getFullPath(dataFile.path)))
            }
        }
        if (mediaActions.length) {
            groups.set('storeMediaFile', { position: requests.length, owners: this.pending_media_actions })
            requests.push(AnkiConnect.multi(mediaActions))
        }
        const responses = requests.length ? await AnkiConnect.invoke('multi', { actions: requests }) as any[] : []
        const result: Record<string, any> = {}
        for (const [operation, item] of groups) result[operation] = { response: responses[item.position], owners: item.owners }
        this.requests_1_result = result
        if (result.createDeck) this.markFailedFiles(AnkiConnect.parse(result.createDeck.response), 'createDeck', result.createDeck.owners)
        await this.parse_requests_1()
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
            if (errors.length && owner) {
                owner.sync_failed = true
                owner.failed_operations ||= new Set()
                owner.failed_operations.add(operation)
                console.error(`AnkiConnect ${operation} failed for ${owner.path}: ${errors.join('; ')}`)
            }
        })
    }

    async findDuplicateNoteId(file: AllFile, note: AnkiConnectNote) {
        const noteIds = await AnkiConnect.invoke('findNotes', { query: `"${encodeURIComponent(file.path)}"` }) as number[]
        if (!Array.isArray(noteIds) || !noteIds.length) return null
        const noteInfos = await AnkiConnect.invoke('notesInfo', { notes: noteIds }) as any[]
        if (!Array.isArray(noteInfos)) return null
        const expected = Object.entries(note.fields || {}).filter(([, value]) => String(value ?? '').trim()).map(([name, value]) => [name, String(value).replace(/\r\n?/g, '\n').trim()])
        if (!expected.length) return null
        const matches = noteInfos.filter(candidate => candidate?.modelName === note.modelName && expected.every(([name, value]) => String(candidate.fields?.[name]?.value ?? '').replace(/\r\n?/g, '\n').trim() === value))
        return matches.length === 1 ? matches[0].noteId : null
    }

    async recoverDuplicateAddNotes(group: any) {
        let fileResponses: any[]
        try { fileResponses = AnkiConnect.parse(group.response) } catch { return }
        for (let fileIndex = 0; fileIndex < fileResponses.length; fileIndex++) {
            const file: AllFile | undefined = group.owners[fileIndex]?.ownFile
            if (!file) continue
            let noteResponses: any[]
            try { noteResponses = AnkiConnect.parse(fileResponses[fileIndex]) } catch { continue }
            for (let noteIndex = 0; noteIndex < noteResponses.length; noteIndex++) {
                const response = noteResponses[noteIndex]
                if (!/duplicate/i.test(String(response?.error || ''))) continue
                try {
                    const id = await this.findDuplicateNoteId(file, file.all_notes_to_add[noteIndex])
                    if (id !== null) { response.error = null; response.result = id }
                } catch (error) { console.warn(`Could not recover duplicate Anki note for ${file.path}.`, error) }
            }
        }
    }

    async parse_requests_1() {
        const groups = this.requests_1_result || {}
        const groupResult = (operation: string): any[] => groups[operation] ? AnkiConnect.parse(groups[operation].response) : []
        if (groups.addNote) await this.recoverDuplicateAddNotes(groups.addNote)
        for (const operation of ['addNote', 'notesInfo', 'updateNoteFields', 'deleteNotes']) {
            const current = groups[operation]
            if (current) this.markFailedFiles(AnkiConnect.parse(current.response), operation, current.owners)
        }
        const mediaGroup = groups.storeMediaFile
        if (mediaGroup) {
            const mediaResults = groupResult('storeMediaFile')
            mediaResults.forEach((response, index) => {
                if (actionHasFailure(response)) {
                    const owner = this.pending_media_actions[index]?.workItem.ownFile
                    if (owner) { owner.sync_failed = true; owner.failed_operations ||= new Set(); owner.failed_operations.add('storeMediaFile') }
                } else {
                    const record = this.pending_media_actions[index]?.record
                    if (record) { this.added_media_records.set(record.key, record); this.added_media_set.add(record.key) }
                }
            })
        }
        const noteIdsByFile = groupResult('addNote')
        const noteInfoByFile = groupResult('notesInfo')
        for (let index = 0; index < noteIdsByFile.length; index++) {
            const file: AllFile | undefined = groups.addNote?.owners[index]?.ownFile
            if (!file) continue
            let noteResponses: any[]
            try { noteResponses = AnkiConnect.parse(noteIdsByFile[index]) } catch (error) { file.sync_failed = true; continue }
            file.note_ids = noteResponses.map(response => {
                try { return AnkiConnect.parse(response) as number } catch { return null }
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
        for (const workItem of this.work_items) {
            const file = workItem.ownFile
            for (const tag of file.managed_tags) this.managed_tags_set.add(tag)
            const candidate = file.sync_failed ? file.getIDsOnlyFile() : (() => { file.writeIDs(); file.removeEmpties(); return file.file })()
            if (candidate === file.original_file) continue
            if (typeof this.app.vault.process === 'function') {
                let conflict = false
                await this.app.vault.process(workItem.sourceFile, current => {
                    if (current.replace(/\r\n?/g, '\n') !== file.original_file) { conflict = true; return current }
                    return candidate
                })
                if (conflict) { file.sync_failed = true; console.warn(`Skipped stale Markdown write for ${file.path}; it will be retried.`) }
            } else {
                const current = await this.app.vault.read(workItem.sourceFile)
                if (current.replace(/\r\n?/g, '\n') === file.original_file) await this.app.vault.modify(workItem.sourceFile, candidate)
                else { file.sync_failed = true; console.warn(`Skipped stale Markdown write for ${file.path}; it will be retried.`) }
            }
        }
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
        addRequest('changeDeck', this.ownFiles.map(file => file.getChangeDecks()))
        const removeActions: AnkiConnect.AnkiConnectRequest[] = []
        const removeOwners: AllFile[] = []
        for (const file of this.ownFiles) {
            const action = file.getClearTags()
            if (action.params.notes.length) { removeActions.push(action); removeOwners.push(file) }
        }
        addRequest('removeTags', removeActions, removeOwners)
        addRequest('addTags', this.ownFiles.map(file => file.getAddTags()))
        if (!requests.length) return
        const responses = await AnkiConnect.invoke('multi', { actions: requests }) as any[]
        for (let index = 0; index < operations.length; index++) {
            try { this.markFailedFiles(AnkiConnect.parse(responses[index]), operations[index], owners[index]) }
            catch (error) {
                for (const file of owners[index]) { file.sync_failed = true; file.failed_operations ||= new Set(); file.failed_operations.add(operations[index]) }
                console.error(`AnkiConnect ${operations[index]} failed before per-file results were returned.`, error)
            }
        }
    }



}
