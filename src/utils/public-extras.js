/**
 * 公开页附加功能的本机偏好与判定逻辑（Star 弹窗 / 龙娘看板娘）。
 *
 * - Star 弹窗：后台开关开时，每次复制订阅成功后都弹；只有「本次关闭」。
 * - 看板娘：后台开关开 + 本机未关闭时显示；关闭后记住，不再出现。
 * 读写统一走 local-preference（回读校验，隐私模式下静默失败返回 false）。
 */

import { readPreference, writePreference } from './local-preference.js';

export const MASCOT_HIDDEN_KEY = 'misub:public-mascot-hidden';
export const GITHUB_REPO_URL = 'https://github.com/salem-2007/MiSub';

const isTrue = (value) => (value === true ? true : undefined);

/** 是否应在复制成功后弹 Star 弹窗：只看后台开关，每次复制都弹。 */
export function shouldShowStarPrompt(extras) {
    return extras?.starPromptEnabled !== false;
}

export function isMascotHidden() {
    return readPreference(MASCOT_HIDDEN_KEY, isTrue, false) === true;
}

export function hideMascot() {
    return writePreference(MASCOT_HIDDEN_KEY, true);
}

/** 是否显示看板娘：后台开关 + 本机未关闭。 */
export function shouldShowMascot(extras) {
    if (extras?.mascotEnabled === false) return false;
    return !isMascotHidden();
}
