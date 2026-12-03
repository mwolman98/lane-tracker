# Lane Tracker

A web app that turns a phone into a lane-position display: mount it on the windshield, and it shows how far the car is from the center of the lane, with the distance to each line. It runs entirely in the browser on the phone. No app install, no server, and no video leaves the device.

**Open it:** https://mwolman98.github.io/lane-tracker/

## Using it

1. Open the link in **Safari** on the iPhone, tap Share, then **Add to Home Screen** so it runs full-screen.
2. Mount the phone in landscape, as close to the car's centerline as you can, with the back camera seeing the road over the hood.
3. Park centered in a straight, marked lane and tap **Setup**:
   - Drag the yellow guide's corners on the video so its left and right edges sit on the lane lines. In the top-down preview, the lines should run straight up and down.
   - Tap **Zero now**. This cancels out a phone that isn't exactly on the centerline.
4. Tap **Done** and drive. **Gauge** switches to a big readout with no video.

The readout is the car's offset from the lane center (◀ left, ▶ right). L and R are the gaps between the car's sides and each line, using the car width set in Setup (default 72 in).

Do all setup while parked. This is a visual aid, not a safety system.

**Test without driving:** on the start screen, choose *Test with a video* and pick a dashcam clip.

## How it works

Plain computer vision, no neural network yet (`lane.js`, about 1.5 ms per frame):

1. The guide area is warped to a top-down view (a homography from the four guide corners).
2. Lane paint is picked out as narrow stripes brighter than the road on both sides, which ignores shadow edges and wide bright areas; yellow paint gets a boost.
3. Each line is found with a sliding-window search (or followed from the last frame) and fit with a curve. The two lines share one curvature term so a solid line steadies a dashed one.
4. The car's offset is measured at the guide's near edge, scaled with the lane width (default 12 ft). Lines that cross the car's center are handed to the next lane, so lane changes are tracked.

## Limits

- Needs visible lane paint. Snow, heavy rain, glare into the sun, and worn or missing lines will drop it to "Searching".
- The offset is measured at the guide's near edge (several meters ahead), so on curves it reads slightly toward the inside.
- iPhones get hot on a sunny dash, especially while charging, and can shut the camera off. Keep it shaded. Max frames per second (Setup) defaults to 15 to limit heat.
- Safari pauses the camera if you switch apps or lock the screen. The app asks the screen to stay on while it runs.

## Development

```sh
npm test                    # runs the pipeline against synthetic road frames with known offsets
python3 -m http.server      # then open http://localhost:8000 (camera works on localhost)
```

`test/synth.js` renders road frames from a pinhole camera model (dashed lines, curves, shadows, yellow paint, lane changes) so accuracy can be checked against ground truth.
