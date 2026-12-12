import {
    computed,
    defineComponent,
    h,
    inject,
    onScopeDispose,
    provide,
    shallowRef,
    toRaw,
    watch,
    type InjectionKey,
    type PropType,
} from 'vue';
import {
    LocalTileServer,
    OverlayCollector,
    TileScheme,
    TileServerRegistry,
    createRasterLayerState,
    type GeoPointInterface,
    type MapCameraPosition,
} from '@mapconductor/js-sdk-core';
import {
    RasterLayer,
    mapContextInternal,
    useMapContext,
    type DefaultSlot,
    type SdkComponent,
} from '@mapconductor/js-sdk-vue';
import { rawStates } from '@mapconductor/js-sdk-vue/internal';
import {
    HeatmapCameraController,
    HeatmapDefaults,
    HeatmapGradient,
    HeatmapPointState,
    HeatmapTileRenderer,
    type HeatmapOverlayState,
} from '@mapconductor/js-heatmap';

// The Vue form of react-heatmap's HeatmapOverlay.tsx: same props, same steps in
// the same order. useEffect → watch(..., { immediate }) with onCleanup,
// useMemo → computed, the context → provide / inject.

/** `HeatmapCameraController` that also reports each zoom it passes on. */
class ZoomNotifyingCameraController extends HeatmapCameraController {
    constructor(renderer: HeatmapTileRenderer, private readonly onZoom: (zoom: number) => void) {
        super(renderer);
    }

    override onCameraChanged(mapCameraPosition: MapCameraPosition): void {
        super.onCameraChanged(mapCameraPosition);
        this.onZoom(mapCameraPosition.zoom);
    }
}

// ─── Context ─────────────────────────────────────────────────────────────────

const HeatmapPointCollectorKey: InjectionKey<OverlayCollector<HeatmapPointState>> =
    Symbol('MapConductorHeatmapPointCollector');

function useHeatmapPointCollector(): OverlayCollector<HeatmapPointState> {
    const ctx = inject(HeatmapPointCollectorKey, null);
    if (!ctx) throw new Error('HeatmapPoint must be rendered inside <HeatmapOverlay>');
    return ctx;
}

function defaultWeightProvider(state: HeatmapPointState): number {
    return state.weight;
}

// ─── HeatmapOverlay ──────────────────────────────────────────────────────────

export interface HeatmapOverlayStateProps {
    state: HeatmapOverlayState;
    radiusPx?: never;
    opacity?: never;
    gradient?: never;
    maxIntensity?: never;
    weightProvider?: never;
}

export interface HeatmapOverlayParamsProps {
    state?: never;
    radiusPx?: number;
    opacity?: number;
    gradient?: HeatmapGradient;
    maxIntensity?: number | null;
    weightProvider?: (state: HeatmapPointState) => number;
}

export type HeatmapOverlayProps = (HeatmapOverlayStateProps | HeatmapOverlayParamsProps) & {
    /** Provide points directly instead of (or in addition to) child HeatmapPoint components. */
    points?: HeatmapPointState[];
    tileSize?: number;
    trackPointUpdates?: boolean;
    disableTileServerCache?: boolean;
};

export const HeatmapOverlay = defineComponent({
    name: 'HeatmapOverlay',
    inheritAttrs: false,
    props: {
        state: Object as PropType<HeatmapOverlayState>,
        radiusPx: Number,
        opacity: Number,
        gradient: Object as PropType<HeatmapGradient>,
        maxIntensity: { type: Number as PropType<number | null>, default: undefined },
        weightProvider: Function as PropType<(state: HeatmapPointState) => number>,
        points: Array as PropType<HeatmapPointState[]>,
        tileSize: Number,
        trackPointUpdates: { type: Boolean, default: undefined },
        disableTileServerCache: { type: Boolean, default: undefined },
    },
    setup(props, { slots }) {
        const stateProp = () => (props.state ? toRaw(props.state) : undefined);
        const tileSize = computed(() => props.tileSize ?? HeatmapTileRenderer.DEFAULT_TILE_SIZE);
        const trackPointUpdates = computed(() => props.trackPointUpdates ?? false);

        const radiusPx = computed(() => stateProp()?.radiusPx ?? props.radiusPx ?? HeatmapDefaults.DEFAULT_RADIUS_PX);
        const opacity = computed(() => stateProp()?.opacity ?? props.opacity ?? HeatmapDefaults.DEFAULT_OPACITY);
        const gradient = computed(() => stateProp()?.gradient ?? props.gradient ?? HeatmapGradient.DEFAULT);
        const maxIntensity = computed(() => stateProp()?.maxIntensity ?? props.maxIntensity ?? null);
        const weightProvider = () => stateProp()?.weightProvider ?? props.weightProvider ?? defaultWeightProvider;

        // Stable per-mount references
        const groupId = `heatmap-${Math.random().toString(36).slice(2)}`;
        const renderer = computed(() => new HeatmapTileRenderer({ tileSize: tileSize.value }));
        const collector = new OverlayCollector<HeatmapPointState>();
        const tileServer = TileServerRegistry.get();

        const mapCtx = useMapContext();
        // 拡張モジュールは SDK 内部側。コントローラは公開型に出していないので
        // 内部アクセサ経由で取り出す。
        const controller = computed(() => (mapCtx ? mapContextInternal(mapCtx).controller : null));

        // RasterLayerState created once
        const rasterState = createRasterLayerState({
            source: {
                type: 'UrlTemplate',
                template: tileServer.urlTemplate({ routeId: groupId, tileSize: tileSize.value }),
                tileSize: tileSize.value,
                maxZoom: 22,
                scheme: TileScheme.XYZ,
            },
            debug: true,
            opacity: Math.max(0, Math.min(1, opacity.value)),
            visible: true,
            id: `heatmap-${groupId}`,
        });

        const isTileServerRegistered = shallowRef(false);
        const hasRenderedOnce = shallowRef(false);
        const pointsVersion = shallowRef(0);
        const updateToken = shallowRef(0);
        let points: ReadonlyMap<string, HeatmapPointState> = new Map();

        // ── Opacity updates without full re-render ──
        watch(opacity, (value) => {
            rasterState.opacity = Math.max(0, Math.min(1, value));
        });

        // ── Register tile server ──────────────────────────────────────────────────
        watch(renderer, (current, _old, onCleanup) => {
            tileServer.register(groupId, current);

            // The `/__tiles/` URL template is only resolvable while the tile
            // Service Worker controls the page, so start it and wait before
            // mounting the RasterLayer (otherwise tile requests 404 or time out).
            let cancelled = false;
            if (LocalTileServer.isServiceWorkerSupported()) {
                tileServer.startServiceWorker('/tile-sw.js');
                tileServer.waitForController().then(() => {
                    if (!cancelled) isTileServerRegistered.value = true;
                });
            } else {
                isTileServerRegistered.value = true;
            }

            onCleanup(() => {
                cancelled = true;
                tileServer.unregister(groupId);
                isTileServerRegistered.value = false;
            });
        }, { immediate: true });

        // ── Camera zoom tracking ──────────────────────────────────────────────────
        // オーバーレイコントローラとして登録すればカメラ変更が伝播してくる
        // （android-heatmap / ios-heatmap の HeatmapCameraController と同じ）。
        //
        // React learns the zoom on every camera move as well: its map view hands
        // out a new context on each camera render, which re-runs that effect and
        // its `updateCameraZoom(state.cameraPosition.zoom)`. The Vue context does
        // not change on camera moves, so the zoom arrives here only at move end,
        // after the map has already fetched the new zoom's tiles with the old one.
        // Those tiles are fetched again (a new cache key) once the zoom settles.
        const cameraZoomToken = shallowRef(0);
        const cameraController = computed(() => new ZoomNotifyingCameraController(renderer.value, (zoom) => {
            if (zoom !== lastCameraZoom) cameraZoomToken.value++;
            lastCameraZoom = zoom;
        }));
        let lastCameraZoom: number | null = null;

        watch([controller, cameraController], ([ctrl, camera], _old, onCleanup) => {
            if (!ctrl) return;

            ctrl.registerOverlayController?.(camera);

            // 初期ズームは state（`mapViewState.cameraPosition`）から取る。
            // 以降の変化は登録済みオーバーレイへの `onCameraChanged` で届く。
            const initial = mapCtx?.state?.cameraPosition ?? null;
            if (initial) {
                renderer.value.updateCameraZoom(initial.zoom);
                lastCameraZoom = initial.zoom;
            }

            onCleanup(() => {
                ctrl.unregisterOverlayController?.(camera);
            });
        }, { immediate: true });

        // ── Subscribe to collector for child-based points ─────────────────────────
        onScopeDispose(collector.subscribe((map) => {
            points = map;
            pointsVersion.value++;
        }));

        // ── trackPointUpdates: listen to individual state changes ─────────────────
        watch(trackPointUpdates, (track, _old, onCleanup) => {
            if (track) {
                collector.setUpdateHandler(() => { updateToken.value++; });
            } else {
                collector.setUpdateHandler(null);
            }
            onCleanup(() => { collector.setUpdateHandler(null); });
        }, { immediate: true });

        // ── points prop → collector ───────────────────────────────────────────────
        watch(() => props.points, (pointsProp) => {
            if (pointsProp === undefined) return;
            collector.replaceAll([...rawStates(pointsProp)]);
        }, { immediate: true });

        const tileSource = () => ({
            type: 'UrlTemplate' as const,
            template: tileServer.urlTemplate({
                routeId: groupId,
                tileSize: tileSize.value,
                cacheKey: cameraZoomToken.value === 0
                    ? String(updateToken.value + pointsVersion.value)
                    : `${updateToken.value + pointsVersion.value}-z${cameraZoomToken.value}`,
            }),
            tileSize: tileSize.value,
            maxZoom: 22,
            scheme: TileScheme.XYZ,
        });

        // ── Re-render when points / settings change ───────────────────────────────
        watch(
            [pointsVersion, updateToken, radiusPx, gradient, maxIntensity, tileSize, renderer],
            () => {
                const wp = weightProvider();
                const heatmapPoints = Array.from(points.values())
                    .flatMap(ps => {
                        const w = wp(ps);
                        if (isNaN(w) || w <= 0) return [];
                        return [{ position: ps.position, weight: w }];
                    });

                renderer.value.update({
                    points: heatmapPoints,
                    radiusPx: radiusPx.value,
                    gradient: gradient.value,
                    maxIntensity: maxIntensity.value,
                });

                if (heatmapPoints.length === 0) {
                    hasRenderedOnce.value = false;
                    return;
                }

                hasRenderedOnce.value = true;
                rasterState.source = tileSource();
            },
            { immediate: true },
        );

        // The zoom settled at a new value: refetch the tiles drawn for the old one.
        watch(cameraZoomToken, () => {
            if (hasRenderedOnce.value) rasterState.source = tileSource();
        });

        // ── Cleanup on unmount ────────────────────────────────────────────────────
        onScopeDispose(() => {
            collector.setUpdateHandler(null);
            collector.clear();
        });

        provide(HeatmapPointCollectorKey, collector);

        return () => [
            isTileServerRegistered.value && hasRenderedOnce.value
                ? h(RasterLayer, { state: rasterState })
                : null,
            slots.default?.(),
        ];
    },
}) as unknown as SdkComponent<HeatmapOverlayProps, DefaultSlot>;

// ─── HeatmapPoint ────────────────────────────────────────────────────────────

export interface HeatmapPointStateProps {
    state: HeatmapPointState;
    position?: never;
}

export interface HeatmapPointPositionProps {
    state?: never;
    position: GeoPointInterface;
    weight?: number;
    id?: string | null;
}

export type HeatmapPointProps = HeatmapPointStateProps | HeatmapPointPositionProps;

const HeatmapPointWithState = defineComponent({
    name: 'HeatmapPointWithState',
    inheritAttrs: false,
    props: {
        state: { type: Object as PropType<HeatmapPointState>, required: true },
    },
    setup(props) {
        const collector = useHeatmapPointCollector();

        watch(() => toRaw(props.state), (state) => {
            collector.add(state);
        }, { immediate: true });

        watch(() => props.state.id, (id, _old, onCleanup) => {
            onCleanup(() => { collector.remove(id); });
        }, { immediate: true });

        return () => null;
    },
});

const HeatmapPointFromPositionProps = defineComponent({
    name: 'HeatmapPointFromPositionProps',
    inheritAttrs: false,
    props: {
        position: { type: Object as PropType<GeoPointInterface>, required: true },
        weight: Number,
        id: String as PropType<string | null>,
    },
    setup(props) {
        const state = new HeatmapPointState({
            position: props.position,
            weight: props.weight,
            id: props.id,
        });

        watch(() => props.position, (position) => { state.position = position; });
        watch(() => props.weight, (weight) => { state.weight = weight ?? 1.0; });

        return () => h(HeatmapPointWithState, { state });
    },
});

/** One heatmap point: `:state`, or `:position` (and `:weight`, `:id`). Goes inside `<HeatmapOverlay>`. */
export const HeatmapPoint = defineComponent({
    name: 'HeatmapPoint',
    inheritAttrs: false,
    props: {
        state: Object as PropType<HeatmapPointState>,
        position: Object as PropType<GeoPointInterface>,
        weight: Number,
        id: String as PropType<string | null>,
    },
    setup(props) {
        return () => {
            if (props.state !== undefined) return h(HeatmapPointWithState, { state: props.state });
            if (props.position === undefined) return null;
            return h(HeatmapPointFromPositionProps, {
                position: props.position,
                weight: props.weight,
                id: props.id,
            });
        };
    },
}) as unknown as SdkComponent<HeatmapPointProps>;

// ─── HeatmapPoints (bulk) ────────────────────────────────────────────────────

export interface HeatmapPointsProps {
    states: HeatmapPointState[];
}

/** Many heatmap points at once. Goes inside `<HeatmapOverlay>`. */
export const HeatmapPoints = defineComponent({
    name: 'HeatmapPoints',
    inheritAttrs: false,
    props: {
        states: { type: Array as PropType<HeatmapPointState[]>, required: true },
    },
    setup(props) {
        const collector = useHeatmapPointCollector();

        watch(() => [props.states, props.states.length] as const, ([states]) => {
            collector.replaceAll([...rawStates(states)]);
        }, { immediate: true });

        onScopeDispose(() => { collector.clear(); });

        return () => null;
    },
}) as unknown as SdkComponent<HeatmapPointsProps>;
