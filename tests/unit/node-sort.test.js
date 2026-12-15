import { describe, expect, it } from 'vitest';
import { normalizeNodeSort, sortNodesForDisplay } from '../../src/utils/node-sort.js';

const nodes = [
    { id: '1', name: '日本02', url: 'trojan://p@jp.example.com:443', enabled: true, createdAt: '2026-01-03T00:00:00Z' },
    { id: '2', name: '香港01', url: 'vless://u@hk.example.com:443', enabled: false, createdAt: '2026-01-01T00:00:00Z' },
    { id: '3', name: '未知节点', url: 'ss://x@1.2.3.4:8388', enabled: true },
    { id: '4', name: '香港02', url: 'vless://u@hk2.example.com:443', enabled: true, createdAt: '2026-01-02T00:00:00Z' },
];
const helpers = {
    protocolOf: (n) => n.url.split('://')[0],
    regionOf: (n) => (n.name.includes('香港') ? 'hk' : n.name.includes('日本') ? 'jp' : ''),
    latencyOf: (n) => ({ 1: 80, 2: 30, 4: 50 })[n.id] ?? null,
};
const ids = (list) => list.map((n) => n.id);

describe('node display sort', () => {
    it('manual keeps original order and does not mutate input', () => {
        const result = sortNodesForDisplay(nodes, { key: 'manual', dir: 'asc' }, helpers);
        expect(ids(result)).toEqual(['1', '2', '3', '4']);
        expect(result).not.toBe(nodes);
    });

    it('sorts by name/protocol/enabled with direction', () => {
        expect(ids(sortNodesForDisplay(nodes, { key: 'name', dir: 'asc' }, helpers))).toEqual(['1', '3', '2', '4']); // zh 拼音序：日本 < 未知 < 香港
        expect(ids(sortNodesForDisplay(nodes, { key: 'name', dir: 'desc' }, helpers))).toEqual(['4', '2', '3', '1']);
        expect(ids(sortNodesForDisplay(nodes, { key: 'protocol', dir: 'asc' }, helpers))).toEqual(['3', '1', '2', '4']);
        expect(ids(sortNodesForDisplay(nodes, { key: 'enabled', dir: 'asc' }, helpers))[3]).toBe('2');
        expect(ids(sortNodesForDisplay(nodes, { key: 'enabled', dir: 'desc' }, helpers))[0]).toBe('2');
    });

    it('unknown region and unmeasured latency always go last', () => {
        expect(ids(sortNodesForDisplay(nodes, { key: 'region', dir: 'asc' }, helpers))).toEqual(['2', '4', '1', '3']);
        expect(ids(sortNodesForDisplay(nodes, { key: 'region', dir: 'desc' }, helpers))).toEqual(['1', '2', '4', '3']);
        expect(ids(sortNodesForDisplay(nodes, { key: 'latency', dir: 'asc' }, helpers))).toEqual(['2', '4', '1', '3']);
        expect(ids(sortNodesForDisplay(nodes, { key: 'latency', dir: 'desc' }, helpers))).toEqual(['1', '4', '2', '3']);
    });

    it('sorts by created time, missing timestamp last', () => {
        expect(ids(sortNodesForDisplay(nodes, { key: 'created', dir: 'asc' }, helpers))).toEqual(['2', '4', '1', '3']);
        expect(ids(sortNodesForDisplay(nodes, { key: 'created', dir: 'desc' }, helpers))).toEqual(['1', '4', '2', '3']);
    });

    it('normalizeNodeSort validates persisted preference', () => {
        expect(normalizeNodeSort({ key: 'latency', dir: 'desc' })).toEqual({ key: 'latency', dir: 'desc' });
        expect(normalizeNodeSort({ key: 'bogus', dir: 'x' })).toEqual({ key: 'manual', dir: 'asc' });
        expect(normalizeNodeSort(null)).toBeUndefined();
        expect(normalizeNodeSort('name')).toBeUndefined();
    });
});
