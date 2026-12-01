export function isUnregisteredPairingStub(creds) {
	if (!creds || typeof creds !== 'object') return false;
	if (creds.registered) return false;
	if (creds.account) return false;
	if (Array.isArray(creds.signalIdentities) && creds.signalIdentities.length > 0) return false;
	return Boolean(creds.me || creds.pairingCode);
}

export function scrubUnregisteredPairingStub(creds) {
	if (!isUnregisteredPairingStub(creds)) return false;
	delete creds.me;
	delete creds.pairingCode;
	return true;
}

export function extractDisconnectStatusCode(lastDisconnect) {
	const err = lastDisconnect?.error;
	const raw = err?.output?.statusCode ?? err?.output?.payload?.statusCode ?? err?.statusCode ?? err?.status;
	const num = Number(raw);
	return Number.isFinite(num) && num > 0 ? num : null;
}

export function classifyDisconnect(lastDisconnect, { stopped = false, attempt = 0 } = {}) {
	if (stopped) {
		return { action: 'stop', statusCode: null, delayMs: 0, message: 'stopped' };
	}
	const statusCode = extractDisconnectStatusCode(lastDisconnect);
	const message =
		lastDisconnect?.error?.output?.payload?.message ||
		lastDisconnect?.error?.message ||
		'';

	if (statusCode === 401) {
		return { action: 'logout', statusCode: 401, delayMs: 0, message };
	}
	if (statusCode === 403) {
		return { action: 'ban', statusCode: 403, delayMs: 0, message };
	}
	if (statusCode === 515) {
		return { action: 'reconnect', statusCode: 515, delayMs: 400, message };
	}
	if (statusCode === 440) {
		const exp = Math.min(30_000, 5_000 * Math.max(1, attempt + 1));
		return { action: 'reconnect', statusCode: 440, delayMs: exp, message };
	}

	const baseDelay = Math.min(15_000, 1_500 * Math.pow(2, Math.min(4, Math.max(0, attempt))));
	return { action: 'reconnect', statusCode, delayMs: baseDelay, message };
}

export function shouldEnableAutoUpdate(envAutoUpdate = process.env.AUTO_UPDATE) {
	return String(envAutoUpdate || '').trim() === '1';
}
