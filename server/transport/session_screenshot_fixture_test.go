package transport

import (
	"compress/gzip"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/png"
	"math/rand/v2"
	"os"
	"path/filepath"
	"testing"
)

const screenshotLargeWidth, screenshotLargeHeight = 6144, 3456

const screenshotLargeArchive = "report-6k.png.gz"

// Use the checked-in archive in all consumers; regeneration is an explicit test operation.
func TestGenerateLargeScreenshotFixture(t *testing.T) {
	dir, enabled := os.LookupEnv("SCREENSHOT_FIXTURE_OUTPUT_DIR")
	if !enabled {
		t.Skip("explicit fixture generation requires SCREENSHOT_FIXTURE_OUTPUT_DIR")
	}
	if !filepath.IsAbs(dir) {
		t.Fatal("fixture output directory must be absolute")
	}

	report := image.NewRGBA(image.Rect(0, 0, screenshotLargeWidth, screenshotLargeHeight))
	// Repeat one seeded noisy row so an outer gzip layer keeps the committed fixture small.
	rng := rand.New(rand.NewPCG(50, 8027))
	for x := 0; x < screenshotLargeWidth; x++ {
		value := rng.Uint32()
		report.SetRGBA(x, 0, color.RGBA{R: byte(value), G: byte(value >> 8), B: byte(value >> 16), A: 255})
	}
	for y := 1; y < screenshotLargeHeight; y++ {
		copy(report.Pix[y*report.Stride:], report.Pix[:report.Stride])
	}

	// Keep the source marker legible at thumbnail size, with a separate one-pixel detail for zoom.
	mark := [...]string{
		"11111 11111 11110 10001 11111 11110",
		"10000 10000 10001 10001 10000 10001",
		"10000 10000 10001 10001 10000 10001",
		"11111 11110 11110 10001 11110 11110",
		"00001 10000 10100 10001 10000 10100",
		"00001 10000 10010 01010 10000 10010",
		"11111 11111 10001 00100 11111 10001",
	}
	const offset, markerScale = 96, 24
	background := image.NewUniform(color.RGBA{R: 18, G: 28, B: 74, A: 255})
	foreground := image.NewUniform(color.White)
	draw.Draw(report, image.Rect(48, 48, 1010, 340), background, image.Point{}, draw.Src)
	for y, line := range mark {
		for x, bit := range line {
			if bit == '1' {
				at := image.Pt(offset+x*markerScale, offset+y*markerScale)
				draw.Draw(report, image.Rectangle{Min: at, Max: at.Add(image.Pt(markerScale, markerScale))}, foreground, image.Point{}, draw.Src)
			}
		}
	}
	for y := 280; y < 312; y++ {
		for x := offset; x < offset+96; x++ {
			if (x+y)%2 == 0 {
				report.Set(x, y, color.White)
			}
		}
	}

	file, err := os.Create(filepath.Join(dir, screenshotLargeArchive))
	if err != nil {
		t.Fatal(err)
	}
	archive := gzip.NewWriter(file)
	encoder := png.Encoder{CompressionLevel: png.NoCompression}
	if err := errors.Join(encoder.Encode(archive, report), archive.Close(), file.Close()); err != nil {
		t.Fatal(err)
	}
}
