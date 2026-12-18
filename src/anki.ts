const ANKI_PORT: number = 8765
const ANKI_REQUEST_TIMEOUT_MS = 30_000
const ANKI_RETRY_DELAYS_MS = [250, 1_000]

import { AnkiConnectNote } from './interfaces/note-interface'

export interface AnkiConnectRequest {
	action: string,
	version: 6,
	params: any
}

const READ_ACTIONS = new Set(['modelNames', 'modelFieldNames', 'findNotes', 'notesInfo', 'getTags'])
const CONNECTION_CHECK_TIMEOUT_MS = 5_000

function isReadOnly(action: string, params: any): boolean {
    if (action !== 'multi') return READ_ACTIONS.has(action)
    return Array.isArray(params?.actions) && params.actions.every(
        (entry: AnkiConnectRequest) => entry && isReadOnly(entry.action, entry.params)
    )
}

export function invoke(action: string, params = {}) {
    const canRetry = isReadOnly(action, params)
    const payload = JSON.stringify({ action, version: 6, params })
    return new Promise((resolve, reject) => {
        let retryIndex = 0
        const send = () => {
            const xhr = new XMLHttpRequest()
            let settled = false
            const fail = (error: Error, networkError = false) => {
                if (settled) return
                settled = true
                // A failed HTTP exchange does not prove a mutation was not applied.
                if (networkError && canRetry && retryIndex < ANKI_RETRY_DELAYS_MS.length) {
                    setTimeout(send, ANKI_RETRY_DELAYS_MS[retryIndex++])
                } else reject(canRetry ? error : new Error(`${error.message}; write outcome is unknown`))
            }
            xhr.addEventListener('error', () => fail(new Error(`Failed to issue AnkiConnect request: ${action}`), true))
            xhr.addEventListener('timeout', () => fail(new Error(`AnkiConnect request timed out: ${action}`)))
            xhr.addEventListener('abort', () => fail(new Error(`AnkiConnect request aborted: ${action}`)))
            xhr.addEventListener('load', () => {
                if (settled) return
                settled = true
                try {
                    if (xhr.status < 200 || xhr.status >= 300) throw new Error(`AnkiConnect HTTP ${xhr.status}: ${action}`)
                    resolve(parse(JSON.parse(xhr.responseText)))
                } catch (error) {
                    reject(error)
                }
            })
            try {
                xhr.open('POST', 'http://127.0.0.1:' + ANKI_PORT.toString())
                xhr.timeout = action === 'modelNames' ? CONNECTION_CHECK_TIMEOUT_MS : ANKI_REQUEST_TIMEOUT_MS
                xhr.send(payload)
            } catch (error) {
                fail(error instanceof Error ? error : new Error(String(error)))
            }
        }
        send()
    })
}

interface AnkiConnectResponse {
    error: string | null
    result: any
}

function isResponse(value: unknown): value is AnkiConnectResponse {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false
    return Object.prototype.hasOwnProperty.call(value, 'error')
        && Object.prototype.hasOwnProperty.call(value, 'result')
}

export function parse<T>(response: unknown): T {
    if (!isResponse(response)) throw new Error('Invalid AnkiConnect response envelope')
    if (response.error !== null) throw new Error(String(response.error))
    return response.result
}

function validateActionResult(request: AnkiConnectRequest, response: unknown): AnkiConnectResponse {
    if (!isResponse(response)) return { error: `Missing or invalid response for ${request.action}`, result: null }
    if (response.error !== null || request.action !== 'multi') return response
    if (!Array.isArray(response.result) || response.result.length !== request.params.actions.length) {
        return { error: 'AnkiConnect returned incomplete or extra results for a multi request', result: null }
    }
    return {
        error: null,
        result: request.params.actions.map(
            (action: AnkiConnectRequest, index: number) => validateActionResult(action, response.result[index])
        ),
    }
}

export function validateMultiResults(actions: AnkiConnectRequest[], results: unknown): AnkiConnectResponse[] {
    const wrapper = validateActionResult(multi(actions), { error: null, result: results })
    return parse(wrapper)
}

// All the rest of these functions only return request objects as opposed to actually carrying out the action. For efficiency!

function request(action: string, params={}): AnkiConnectRequest {
	return {action, version:6, params}
}

export function multi(actions: AnkiConnectRequest[]): AnkiConnectRequest {
	return request('multi', {actions: actions})
}

export function addNote(note: AnkiConnectNote): AnkiConnectRequest {
	return request('addNote', {note: note})
}

export function createDeck(deck: string): AnkiConnectRequest {
	return request('createDeck', {deck: deck})
}

export function deleteNotes(note_ids: number[]): AnkiConnectRequest {
	return request('deleteNotes', {notes: note_ids})
}

export function updateNoteFields(id: number, fields: Record<string, string>): AnkiConnectRequest {
	return request(
		'updateNoteFields', {
			note: {
				id: id,
				fields: fields
			}
		}
	)
}

export function notesInfo(note_ids: number[]): AnkiConnectRequest {
	return request(
		'notesInfo', {
			notes: note_ids
		}
	)
}

export function changeDeck(card_ids: number[], deck: string): AnkiConnectRequest {
	return request(
		'changeDeck', {
			cards: card_ids,
			deck: deck
		}
	)
}

export function removeTags(note_ids: number[], tags: string): AnkiConnectRequest {
	return request(
		'removeTags', {
			notes: note_ids,
			tags: tags
		}
	)
}

export function addTags(note_ids: number[], tags: string): AnkiConnectRequest {
	return request(
		'addTags', {
			notes: note_ids,
			tags: tags
		}
	)
}

export function getTags(): AnkiConnectRequest {
	return request('getTags')
}

export function storeMediaFile(filename: string, data: string): AnkiConnectRequest {
	return request(
		'storeMediaFile', {
			filename: filename,
			data: data
		}
	)
}

export function storeMediaFileByPath(filename: string, path: string): AnkiConnectRequest {
	return request(
		'storeMediaFile', {
			filename: filename,
			path: path
		}
	)
}
