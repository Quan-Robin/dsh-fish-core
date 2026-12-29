import { isHibernating, resolveRuntimeProfileFlags } from '../host/config.js';

// Configured capability and permission to execute now are deliberately distinct.
// A sleeping installation must still be able to wake when its deadline passes.
export function backgroundPolicy({ getConfig, getExplicit = () => null, getBudget = () => null, now = Date.now }) {
	const profile = () => resolveRuntimeProfileFlags(getConfig(), { explicitConfig: getExplicit() });
	function allows(subsystem = '') {
		const cfg = getConfig();
		if (isHibernating(cfg, now()) || (subsystem && !profile()[subsystem])) return false;
		try {
			return !getBudget(cfg.budget)?.pauseBackground;
		} catch {
			// A failed budget read must not authorise extra work.
			return false;
		}
	}
	return { profile, allows };
}
