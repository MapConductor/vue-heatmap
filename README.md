# @mapconductor/vue-heatmap

Heatmap overlay for the MapConductor Vue SDK. The heatmap logic is
`@mapconductor/js-heatmap`; this package adds `<HeatmapOverlay>`,
`<HeatmapPoint>` and `<HeatmapPoints>`.

```vue
<script setup lang="ts">
import { createGeoPoint } from '@mapconductor/js-sdk-core';
import { HeatmapOverlay, HeatmapPoints, HeatmapPointState } from '@mapconductor/vue-heatmap';

const points = [
  new HeatmapPointState({ position: createGeoPoint({ latitude: 35.681, longitude: 139.767 }) }),
  new HeatmapPointState({ position: createGeoPoint({ latitude: 35.689, longitude: 139.700 }), weight: 2 }),
];
</script>

<template>
  <MapLibreMapView :state="state">
    <HeatmapOverlay :radius-px="20" :opacity="0.8">
      <HeatmapPoints :states="points" />
    </HeatmapOverlay>
  </MapLibreMapView>
</template>
```

Same props as react-heatmap's components; the points go in the default slot (or
the `points` prop). Tiles are served by the local tile server, so the app must
serve js-sdk-core's `tile-sw.js` at `/tile-sw.js`. A full example is in
`../examples/basic` (Heatmap Layer).
