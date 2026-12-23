import { DirectionalLight, HemisphereLight } from 'three';

export function volumeColor(volume: number): string {
  const stops = [
    { at: 0, rgb: [57, 185, 128] },
    { at: 0.5, rgb: [228, 207, 70] },
    { at: 0.75, rgb: [237, 135, 61] },
    { at: 1, rgb: [227, 75, 75] },
  ];
  const value = Math.max(0, Math.min(1, volume));
  let index = 0;
  while (index < stops.length - 2 && value > stops[index + 1]!.at) index++;
  const from = stops[index]!;
  const to = stops[index + 1]!;
  const amount = (value - from.at) / (to.at - from.at);
  return `#${from.rgb
    .map((channel, i) =>
      Math.round(channel + (to.rgb[i]! - channel) * amount)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

/** Небесный свет заполняет тени, тёплый верхний и холодный боковой подчёркивают грани. */
export function graphLights() {
  const sky = new HemisphereLight(0xf1f6ff, 0xb5b9cf, 1.45);
  const key = new DirectionalLight(0xfff5de, 2.25);
  key.position.set(-4, 6, 5);
  const rim = new DirectionalLight(0xc5ddff, 1.6);
  rim.position.set(4, 1, -4);
  return [sky, key, rim];
}
