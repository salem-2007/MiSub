import { describe, expect, it } from 'vitest';
import {
    availablePlatforms,
    countClients,
    detectPlatform,
    filterClients,
} from '../../src/utils/platform.js';

const clients = [
    { id: 'a', name: 'A', platforms: ['windows', 'macos'] },
    { id: 'b', name: 'B', platforms: ['android'] },
    { id: 'c', name: 'C', platforms: ['ios'] },
    { id: 'd', name: 'D', platforms: ['ios', 'macos'] },
    { id: 'e', name: 'E', platforms: ['android', 'windows'] },
    { id: 'f', name: 'F', platforms: ['ios'] },
];

describe('detectPlatform', () => {
    it('识别 iOS / Android / Windows / macOS', () => {
        expect(detectPlatform('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)')).toBe('ios');
        expect(detectPlatform('Mozilla/5.0 (Linux; Android 14; Pixel 8)')).toBe('android');
        expect(detectPlatform('Mozilla/5.0 (Windows NT 10.0; Win64; x64)')).toBe('windows');
        expect(detectPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 0)).toBe('macos');
    });
    it('iPadOS 桌面 UA 按触摸点数识别为 iOS，未知返回 null', () => {
        expect(detectPlatform('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 5)).toBe('ios');
        expect(detectPlatform('')).toBeNull();
        expect(detectPlatform('curl/8.0')).toBeNull();
    });
});

describe('filterClients', () => {
    it('按平台筛选且默认只展示前 4 个', () => {
        expect(filterClients(clients, 'ios', 'ios').map((c) => c.id)).toEqual(['c', 'd', 'f']);
        expect(filterClients(clients, 'all', null)).toHaveLength(4);
        expect(filterClients(clients, 'all', null, true)).toHaveLength(6);
    });
    it('全部筛选时识别平台的客户端排前面', () => {
        expect(filterClients(clients, 'all', 'ios', true).map((c) => c.id)).toEqual([
            'c', 'd', 'f', 'a', 'b', 'e',
        ]);
    });
    it('availablePlatforms / countClients', () => {
        expect(availablePlatforms(clients)).toEqual(['ios', 'android', 'windows', 'macos']);
        expect(countClients(clients, 'ios')).toBe(3);
        expect(countClients(clients, 'all')).toBe(6);
    });
});
