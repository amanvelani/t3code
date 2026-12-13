#!/usr/bin/env node

// Renders the Android launcher and splash artwork.

import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import sharp from "sharp";

// Android applies its own mask to these full-bleed canvases.
const ADAPTIVE_CANVAS = 432;
const SPLASH_CANVAS = 1152;
const OUTPUT_DIRECTORY = "apps/mobile/assets";

export class AndroidIconRenderError extends Schema.TaggedError<AndroidIconRenderError>()(
  "AndroidIconRenderError",
  { layer: Schema.String, cause: Schema.Defect() },
) {}

const solidCanvas = (layer: string, size: number, background = "#07162c") =>
  Effect.tryPromise({
    try: () =>
      sharp({ create: { width: size, height: size, channels: 4, background } })
        .png()
        .toBuffer(),
    catch: (cause) => new AndroidIconRenderError({ layer, cause }),
  });

const exportAndroidIcons = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repositoryRoot = path.resolve(import.meta.dirname, "..");
  const source = yield* fs.readFileString(
    path.join(repositoryRoot, "assets/prod/app-icon.icon/Assets/text.svg"),
  );
  const mark = (layer: string, size: number, scale = 0.7) =>
    Effect.tryPromise({
      try: () => {
        const inset = Math.round((size * (1 - scale)) / 2);
        const svg =
          layer === "notification" || layer === "monochrome"
            ? source.replace('stroke="url(#blue)"', 'stroke="white"')
            : source;
        return sharp(Buffer.from(svg), { density: 720 })
          .resize(size - inset * 2)
          .extend({
            top: inset,
            bottom: inset,
            left: inset,
            right: inset,
            background: "transparent",
          })
          .png()
          .toBuffer();
      },
      catch: (cause) => new AndroidIconRenderError({ layer, cause }),
    });
  const outputs = [
    ["android-icon-foreground.png", yield* mark("foreground", ADAPTIVE_CANVAS)],
    ["android-icon-mark.png", yield* mark("monochrome", ADAPTIVE_CANVAS)],
    // Android uses the alpha silhouette and applies its own notification color.
    ["android-notification-icon.png", yield* mark("notification", 96, 1)],
    ["android-icon-background-dev.png", yield* solidCanvas("dev-background", ADAPTIVE_CANVAS)],
    [
      "android-icon-background-nightly.png",
      yield* solidCanvas("nightly-background", ADAPTIVE_CANVAS),
    ],
    ["android-splash-icon-dev.png", yield* mark("dev-splash", SPLASH_CANVAS)],
    ["android-splash-icon-nightly.png", yield* mark("nightly-splash", SPLASH_CANVAS)],
    ["android-splash-icon-prod.png", yield* mark("prod-splash", SPLASH_CANVAS)],
  ] as const;
  for (const [name, contents] of outputs) {
    yield* fs.writeFile(path.join(repositoryRoot, OUTPUT_DIRECTORY, name), contents);
    yield* Console.log(`wrote ${OUTPUT_DIRECTORY}/${name}`);
  }
});

if (import.meta.main) {
  exportAndroidIcons.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain);
}
