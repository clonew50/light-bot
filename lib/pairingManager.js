import fs from 'node:fs';
import path from 'node:path';

export function normalizePairingPhone(raw) {
	let s = String(raw || '').trim();
	if (s.includes('@')) s = s.split('@')[0];
	if (s.includes(':')) s = s.split(':')[0];
	let digits = s.replace(/[^0-9]/g, '');
	if (digits.startsWith('00') && digits.length >= 10) digits = digits.slice(2);
	if (/^200(1[0125]\d{8})$/.test(digits)) digits = '20' + digits.slice(3);
	return digits;
}

export function isValidPairingPhone(digits) {
	return Boolean(digits && !digits.startsWith('0') && /^\d{6,15}$/.test(digits));
}

export function formatPairingCode(rawCode) {
	const clean = String(rawCode || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
	if (!clean) return String(rawCode || '').trim();
	return clean.match(/.{1,4}/g)?.join('-') || clean;
}

export function isRateOverlimitError(err) {
	if (!err) return false;
	const status = err?.output?.statusCode ?? err?.statusCode ?? err?.status;
	if (Number(status) === 429) return true;
	const parts = [
		err?.message,
		err?.output?.payload?.message,
		err?.output?.payload?.error,
		typeof err?.data === 'string' ? err.data : '',
	]
		.filter(Boolean)
		.join(' ');
	return /rate-?overlimit|too many requests|429/i.test(parts);
}

export function shouldAutoPairOnBoot({ registered = false, loginMode = 'code', envAutoPair = process.env.AUTO_PAIR_ON_BOOT } = {}) {
	if (registered || loginMode === 'qr') return false;
	return String(envAutoPair || '').trim() === '1';
}

export function createMainPairingCoordinator({
	cooldownFile = '',
	rateLimitCooldownMs = 120_000,
	nowFn = Date.now,
} = {}) {
	let rateLimitUntil = 0;
	let rateLimitedPhone = '';
	let inFlightPromise = null;

	function loadCooldownFromDisk() {
		if (!cooldownFile) return;
		try {
			if (!fs.existsSync(cooldownFile)) return;
			const parsed = JSON.parse(fs.readFileSync(cooldownFile, 'utf8'));
			const until = Number(parsed?.rateLimitUntil || 0);
			if (until > nowFn()) {
				rateLimitUntil = until;
				rateLimitedPhone = String(parsed?.phone || '');
			} else {
				try {
					fs.rmSync(cooldownFile, { force: true });
				} catch {}
			}
		} catch {}
	}

	function saveCooldownToDisk(until, phone) {
		if (!cooldownFile) return;
		try {
			fs.mkdirSync(path.dirname(cooldownFile), { recursive: true });
			fs.writeFileSync(cooldownFile, JSON.stringify({ rateLimitUntil: until, phone: phone || '', updatedAt: nowFn() }));
		} catch {}
	}

	function clearCooldown() {
		rateLimitUntil = 0;
		rateLimitedPhone = '';
		if (!cooldownFile) return;
		try {
			if (fs.existsSync(cooldownFile)) fs.rmSync(cooldownFile, { force: true });
		} catch {}
	}

	function getRateLimitUntil(phone = '') {
		const now = nowFn();
		if (rateLimitUntil <= now) {
			if (rateLimitUntil !== 0) clearCooldown();
			return 0;
		}
		if (phone && rateLimitedPhone && normalizePairingPhone(phone) !== rateLimitedPhone) {
			return 0;
		}
		return rateLimitUntil;
	}

	function getCooldownRemainingSec(phone = '') {
		const until = getRateLimitUntil(phone);
		if (!until) return 0;
		return Math.max(0, Math.ceil((until - nowFn()) / 1000));
	}

	loadCooldownFromDisk();

	async function requestCode({ phone, registered = false, ensureReady, issueCode, onSuccess, onError } = {}) {
		const normalized = normalizePairingPhone(phone);
		if (!isValidPairingPhone(normalized)) {
			throw new Error('رقم الهاتف غير صالح — أدخل الرقم بالرمز الدولي بدون أصفار زائدة');
		}
		if (registered) {
			throw new Error('البوت مسجل بالفعل. أعد ضبط الجلسة أولاً لتغيير الرقم.');
		}
		if (inFlightPromise) {
			return inFlightPromise;
		}
		const remainingSec = getCooldownRemainingSec(normalized);
		if (remainingSec > 0) {
			const cooldownErr = new Error(`rate-overlimit (انتظر ${remainingSec} ثانية)`);
			cooldownErr.rateLimited = true;
			cooldownErr.cooldownSeconds = remainingSec;
			cooldownErr.rateLimitUntil = rateLimitUntil;
			await onError?.(cooldownErr, {
				rateLimited: true,
				rateLimitUntil,
				cooldownSeconds: remainingSec,
			});
			throw cooldownErr;
		}

		inFlightPromise = (async () => {
			try {
				if (typeof ensureReady === 'function') {
					await ensureReady();
				}
				const rawCode = await issueCode(normalized);
				const formatted = formatPairingCode(rawCode);
				clearCooldown();
				await onSuccess?.(formatted, normalized);
				return formatted;
			} catch (err) {
				const rateLimited = isRateOverlimitError(err);
				if (rateLimited) {
					rateLimitUntil = nowFn() + rateLimitCooldownMs;
					rateLimitedPhone = normalized;
					saveCooldownToDisk(rateLimitUntil, normalized);
					err.rateLimited = true;
					err.cooldownSeconds = Math.max(1, Math.ceil(rateLimitCooldownMs / 1000));
					err.rateLimitUntil = rateLimitUntil;
				}
				await onError?.(err, {
					rateLimited,
					rateLimitUntil: rateLimited ? rateLimitUntil : getRateLimitUntil(normalized),
					cooldownSeconds: rateLimited ? Math.max(1, Math.ceil(rateLimitCooldownMs / 1000)) : getCooldownRemainingSec(normalized),
				});
				throw err;
			} finally {
				inFlightPromise = null;
			}
		})();

		return inFlightPromise;
	}

	return {
		requestCode,
		clearCooldown,
		getRateLimitUntil,
		getCooldownRemainingSec,
	};
}
