import { browser } from '@wdio/globals';

interface BrowserLog {
    level: string;
    message: string;
}

export async function scanVaultAndWait(): Promise<BrowserLog[]> {
    const button = await $('aria/Obsidian_to_Anki - Scan Vault');
    await expect(button).toExist();
    await browser.getLogs('browser');
    await button.click();

    const logs: BrowserLog[] = [];
    await browser.waitUntil(async () => {
        logs.push(...(await browser.getLogs('browser') as BrowserLog[]));
        const failed = logs.find(({ message }) =>
            /Anki connection check failed\.|Vault scan failed;/.test(message));
        if (failed) throw new Error(failed.message);
        return logs.some(({ message }) => message.includes('Vault sync completed.'));
    }, { timeout: 25_000, interval: 250, timeoutMsg: 'Vault sync never reported completion' });
    return logs;
}
