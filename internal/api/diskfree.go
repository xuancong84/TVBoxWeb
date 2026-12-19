package api

import (
	"os"
	"path/filepath"
)

// diskFree 返回下载文件夹所在磁盘的剩余/总空间。
// 先解开符号链接（如 ~/Movies -> /media/x/NAS-root/Media/Movies），统计的就是真实挂载点所在的文件系统，
// 而不是链接所在的根分区；文件夹还不存在时往上找最近的已存在父目录。
func diskFree(dir string) (free, total uint64, mount string, err error) {
	p := dir
	for {
		if r, e := filepath.EvalSymlinks(p); e == nil {
			p = r
			break
		}
		parent := filepath.Dir(p)
		if parent == p {
			break
		}
		p = parent
	}
	if _, e := os.Stat(p); e != nil {
		return 0, 0, "", e
	}
	free, total, err = statDisk(p)
	return free, total, p, err
}
