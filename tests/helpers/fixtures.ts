import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { id: pluginId } = require('../../manifest.json') as { id: string };

export function resetPluginSettings(vault = 'tests/test_vault'): void {
    // The launcher removes non-hidden vault entries between specs. Reset the
    // generated plugin data too, before any per-suite settings are overlaid.
    rmSync(join(vault, '.obsidian', 'plugins', pluginId, 'data.json'), { force: true });
}

export async function finishFixture(closeWindow: () => Promise<unknown>, vault = 'tests/test_vault'): Promise<void> {
    try {
        await closeWindow();
    } finally {
        // The Docker launcher waits on this even if an assertion or close fails.
        writeFileSync(join(vault, 'unlock'), '');
    }
}
