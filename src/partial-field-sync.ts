export function buildUpdateFields(
	fields: Record<string, string>,
	explicitFields: Iterable<string>
): Record<string, string> {
	const presentFields = new Set(explicitFields)
	const update: Record<string, string> = {}

	for (const [fieldName, fieldValue] of Object.entries(fields)) {
		if (presentFields.has(fieldName)) {
			update[fieldName] = fieldValue
		}
	}

	return update
}
