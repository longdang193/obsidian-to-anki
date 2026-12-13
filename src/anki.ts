const ANKI_PORT: number = 8765
const ANKI_REQUEST_TIMEOUT_MS = 30_000
const ANKI_RETRY_DELAYS_MS = [250, 1_000]

import { AnkiConnectNote } from './interfaces/note-interface'

export interface AnkiConnectRequest {
	action: string,
	version: 6,
	params: any
}

export function invoke(action: string, params={}) {
    return new Promise((resolve, reject) => {
        let retryIndex = 0
        const send = () => {
            const xhr = new XMLHttpRequest()
            let settled = false
            const retryOrReject = (error: Error) => {
                if (settled) return
                settled = true
                if (retryIndex < ANKI_RETRY_DELAYS_MS.length) {
					setTimeout(send, ANKI_RETRY_DELAYS_MS[retryIndex++])
                } else reject(error)
            }
            xhr.timeout = ANKI_REQUEST_TIMEOUT_MS
            xhr.addEventListener('error', () => retryOrReject(new Error(`Failed to issue AnkiConnect request: ${action}`)))
            xhr.addEventListener('timeout', () => retryOrReject(new Error(`AnkiConnect request timed out: ${action}`)))
            xhr.addEventListener('abort', () => retryOrReject(new Error(`AnkiConnect request aborted: ${action}`)))
            xhr.addEventListener('load', () => {
                if (settled) return
                settled = true
                try {
                    const response = JSON.parse(xhr.responseText)
                    if (Object.getOwnPropertyNames(response).length != 2) throw new Error('response has an unexpected number of fields')
                    if (!Object.prototype.hasOwnProperty.call(response, 'error')) throw new Error('response is missing required error field')
                    if (!Object.prototype.hasOwnProperty.call(response, 'result')) throw new Error('response is missing required result field')
                    if (response.error) throw new Error(String(response.error))
                    resolve(response.result)
                } catch (error) {
                    reject(error)
                }
            })
            try {
                xhr.open('POST', 'http://127.0.0.1:' + ANKI_PORT.toString())
                xhr.send(JSON.stringify({action, version: 6, params}))
            } catch (error) {
                retryOrReject(error instanceof Error ? error : new Error(String(error)))
            }
        }
        send()
    });
}

export function parse<T>(response: {error: string, result: T}): T {
	//Helper function for parsing the result of a multi
	if (Object.getOwnPropertyNames(response).length != 2) {
		throw 'response has an unexpected number of fields'
	}
	if (!(response.hasOwnProperty('error'))) {
		throw 'response is missing required error field'
	}
	if (!(response.hasOwnProperty('result'))) {
		throw 'response is missing required result field';
	}
	if (response.error) {
		throw response.error
	}
	return response.result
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
