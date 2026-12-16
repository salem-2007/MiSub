/**
 * 公开页附加功能的判定逻辑（Star 弹窗）。
 *
 * Star 弹窗：后台开关开时，每次复制订阅成功后都弹；只有「本次关闭」。
 */

export const GITHUB_REPO_URL = 'https://github.com/salem-2007/MiSub';

/** 是否应在复制成功后弹 Star 弹窗：只看后台开关，每次复制都弹。 */
export function shouldShowStarPrompt(extras) {
    return extras?.starPromptEnabled !== false;
}
