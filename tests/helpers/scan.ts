import { browser } from '@wdio/globals';

interface BrowserLog {
    level: string;
    message: string;
}

const START_TIMEOUT_MS = 8_000;
// Allow AnkiConnect's 3 x 30-second request attempts plus backoffs to report
// their own error. The enclosing Mocha test leaves room for setup/diagnostics.
const SCAN_TIMEOUT_MS = 100_000;
const FAILURE = /Anki connection check failed\.|Vault scan failed;|Vault scan aborted: invalid scan directory/;

export async function scanVaultAndWait(logDir: string): Promise<BrowserLog[]> {
    const logs: BrowserLog[] = [];
    let started = false;
    let completed = false;
    let failure = '';
    const poll = async () => {
        for (const log of await browser.getLogs('browser') as BrowserLog[]) {
            logs.push(log);
            if (log.message.includes('Checking connection to Anki...')) started = true;
            if (log.message.includes('Vault sync completed.')) completed = true;
            if (FAILURE.test(log.message)) failure ||= log.message;
        }
    };
    try {
        const button = await $('aria/Obsidian_to_Anki - Scan Vault');
        await expect(button).toExist();
        await browser.getLogs('browser');
        await button.click();
        await browser.waitUntil(async () => {
            await poll();
            return started || completed || Boolean(failure);
        }, { timeout: START_TIMEOUT_MS, interval: 250, timeoutMsg: 'Vault scan did not start after clicking' });
        if (!failure && !completed) {
            await browser.waitUntil(async () => {
                await poll();
                return completed || Boolean(failure);
            }, { timeout: SCAN_TIMEOUT_MS, interval: 250, timeoutMsg: 'Vault scan started but never reported completion' });
        }
        if (failure) throw new Error(failure);
        return logs;
    } catch (error) {
        console.error('Vault scan browser logs:', logs.slice(-40));
        try {
            await browser.saveScreenshot(`${logDir}/Obsidian Scan Failure.png`);
        } catch (screenshotError) {
            console.warn('Could not save vault scan failure screenshot:', screenshotError);
        }
        throw error;
    }
}
