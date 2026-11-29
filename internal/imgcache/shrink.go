package imgcache

import (
	"bytes"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"log"
	"os"
	"path/filepath"
	"strings"

	// 注册解码器（JPEG/PNG；WebP/AVIF/动图 GIF 标准库解不了，保持原样）
	_ "image/gif"
)

const (
	// 封面卡片最宽也就两三百像素（高分屏 2x 也不到 500），超过这个尺寸
	// 纯属浪费流量和内存文件系统空间，还会让加载偶尔卡得很慢。
	maxW = 480
	maxH = 720
	// 超过这个字节数才考虑压缩（再小的图重编码收益不大，还有画质损失）。
	shrinkMinBytes = 100 << 10
	// 解码像素上限，防止恶意/异常图片把内存撑爆。
	maxDecodePixels = 60_000_000
	jpegQuality     = 82
)

// shrink 对过大的封面图缩小像素 + 重新编码，返回新的字节；
// 不需要/无法处理（不是 JPEG/PNG、解码失败、缩完反而更大）时原样返回 (data, false)。
func shrink(data []byte) ([]byte, bool) {
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil || (format != "jpeg" && format != "png") || cfg.Width*cfg.Height > maxDecodePixels {
		return data, false
	}
	// 像素已经不大、体积也不算大 → 不动
	if cfg.Width <= maxW*5/4 && cfg.Height <= maxH*5/4 && len(data) < 3*shrinkMinBytes {
		return data, false
	}
	src, _, err := image.Decode(bytes.NewReader(data))
	if err != nil {
		return data, false
	}
	dst := downscale(src, maxW, maxH)
	var buf bytes.Buffer
	if hasAlpha(dst) {
		enc := png.Encoder{CompressionLevel: png.BestCompression}
		if err := enc.Encode(&buf, dst); err != nil {
			return data, false
		}
	} else if err := jpeg.Encode(&buf, dst, &jpeg.Options{Quality: jpegQuality}); err != nil {
		return data, false
	}
	if buf.Len() >= len(data) {
		return data, false
	}
	return buf.Bytes(), true
}

func hasAlpha(img *image.NRGBA) bool {
	for i := 3; i < len(img.Pix); i += 4 {
		if img.Pix[i] != 255 {
			return true
		}
	}
	return false
}

// downscale 用面积平均（box filter）缩小到不超过 maxW×maxH（不放大）。
func downscale(src image.Image, maxW, maxH int) *image.NRGBA {
	b := src.Bounds()
	sw, sh := b.Dx(), b.Dy()
	dw, dh := sw, sh
	if sw > maxW || sh > maxH {
		s := float64(maxW) / float64(sw)
		if t := float64(maxH) / float64(sh); t < s {
			s = t
		}
		dw, dh = int(float64(sw)*s+0.5), int(float64(sh)*s+0.5)
		if dw < 1 {
			dw = 1
		}
		if dh < 1 {
			dh = 1
		}
	}
	dst := image.NewNRGBA(image.Rect(0, 0, dw, dh))
	for y := 0; y < dh; y++ {
		y0 := b.Min.Y + y*sh/dh
		y1 := b.Min.Y + (y+1)*sh/dh
		if y1 <= y0 {
			y1 = y0 + 1
		}
		for x := 0; x < dw; x++ {
			x0 := b.Min.X + x*sw/dw
			x1 := b.Min.X + (x+1)*sw/dw
			if x1 <= x0 {
				x1 = x0 + 1
			}
			var r, g, bl, a, n uint64
			for yy := y0; yy < y1; yy++ {
				for xx := x0; xx < x1; xx++ {
					c := color.NRGBAModel.Convert(src.At(xx, yy)).(color.NRGBA)
					r += uint64(c.R)
					g += uint64(c.G)
					bl += uint64(c.B)
					a += uint64(c.A)
					n++
				}
			}
			dst.SetNRGBA(x, y, color.NRGBA{uint8(r / n), uint8(g / n), uint8(bl / n), uint8(a / n)})
		}
	}
	return dst
}

// shrinkExisting 启动后在后台把缓存目录里已有的大图逐个压小（一次一张，不抢资源）。
// 幂等：已经压过/本来就小的文件会被跳过；保留原修改时间，不打乱「从最老的开始清」的淘汰顺序。
func shrinkExisting(dir string) {
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	var n, saved int64
	var cnt int
	for _, e := range entries {
		if e.IsDir() || strings.HasSuffix(e.Name(), ".tmp") {
			continue
		}
		info, err := e.Info()
		if err != nil || info.Size() < shrinkMinBytes {
			continue
		}
		p := filepath.Join(dir, e.Name())
		b, err := os.ReadFile(p)
		if err != nil {
			continue
		}
		nb, ok := shrink(b)
		if !ok {
			continue
		}
		tmp := p + ".tmp"
		if os.WriteFile(tmp, nb, 0o600) != nil {
			continue
		}
		_ = os.Chtimes(tmp, info.ModTime(), info.ModTime())
		if os.Rename(tmp, p) != nil {
			_ = os.Remove(tmp)
			continue
		}
		cnt++
		n += int64(len(b))
		saved += int64(len(b) - len(nb))
	}
	if cnt > 0 {
		log.Printf("[imgcache] 压缩已缓存的大图 %d 张：%.1fMB → %.1fMB", cnt, float64(n)/1e6, float64(n-saved)/1e6)
	}
}
