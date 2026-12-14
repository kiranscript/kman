package dashboard

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/kiranscript/kman/internal/admin"
)

const maxRestoreUploadBytes int64 = 512 << 20

// SystemService is the system/maintenance subset of the admin service mounted
// at /ui/api/system/*.
type SystemService interface {
	SystemStatus(context.Context) (admin.SystemStatus, error)
	UpdateGeoIP(context.Context, admin.GeoIPUpdateRequest) (admin.GeoIPStatus, error)
	RestoreDatabase(context.Context, string) (admin.RestoreResult, error)
	RekeyMasterKey(context.Context) (admin.RekeyResult, error)
}

// SystemHandler returns the HTTP handler for /ui/api/system/* routes, ready to
// mount via MountUIAPI("/ui/api/system", ...). High-risk mutations (restore and
// rekey) enforce an active 5-minute step-up elevation via RequireStepUp.
func (s *Server) SystemHandler(sys SystemService) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ui/api/system/status", func(w http.ResponseWriter, r *http.Request) {
		if sys == nil {
			writeUIAPIError(w, http.StatusServiceUnavailable, "unavailable", "dashboard service is unavailable")
			return
		}
		st, err := sys.SystemStatus(r.Context())
		if err != nil {
			s.writeUIAdminError(w, r.URL.Path, err)
			return
		}
		if s.demo != nil {
			st.Demo = true
		}
		writeUIJSON(w, http.StatusOK, st)
	})
	mux.HandleFunc("POST /ui/api/system/geoip/update", func(w http.ResponseWriter, r *http.Request) {
		if sys == nil {
			writeUIAPIError(w, http.StatusServiceUnavailable, "unavailable", "dashboard service is unavailable")
			return
		}
		var req admin.GeoIPUpdateRequest
		if !decodeUIJSONBody(w, r, &req, false) {
			return
		}
		st, err := sys.UpdateGeoIP(r.Context(), req)
		if err != nil {
			s.writeUIAdminError(w, r.URL.Path, err)
			return
		}
		writeUIJSON(w, http.StatusOK, st)
	})
	mux.Handle("POST /ui/api/system/restore", s.RequireStepUp(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if sys == nil {
			writeUIAPIError(w, http.StatusServiceUnavailable, "unavailable", "dashboard service is unavailable")
			return
		}
		s.handleUISystemRestore(w, r, sys)
	})))
	mux.Handle("POST /ui/api/system/rekey", s.RequireStepUp(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if sys == nil {
			writeUIAPIError(w, http.StatusServiceUnavailable, "unavailable", "dashboard service is unavailable")
			return
		}
		var req struct{}
		if !decodeUIJSONBody(w, r, &req, false) {
			return
		}
		res, err := sys.RekeyMasterKey(r.Context())
		if err != nil {
			s.writeUIAdminError(w, r.URL.Path, err)
			return
		}
		writeUIJSON(w, http.StatusOK, res)
	})))
	mux.HandleFunc("/ui/api/system/", func(w http.ResponseWriter, r *http.Request) {
		writeUIAPIError(w, http.StatusNotFound, string(admin.CodeNotFound), "no such UI API route: "+r.Method+" "+r.URL.Path)
	})
	return mux
}

func (s *Server) handleUISystemRestore(w http.ResponseWriter, r *http.Request, sys SystemService) {
	// Lift the listener's short request read deadline for backup file uploads;
	// size is still bounded by MaxBytesReader.
	rc := http.NewResponseController(w)
	_ = rc.SetReadDeadline(time.Time{})

	tmpPath, err := writeUploadedBackup(w, r)
	if tmpPath != "" {
		defer os.Remove(tmpPath)
	}
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) || errors.Is(err, errRestoreTooLarge) {
			writeUIAPIError(w, http.StatusRequestEntityTooLarge, "too_large", fmt.Sprintf("backup file exceeds maximum size of %d bytes", maxRestoreUploadBytes))
			return
		}
		writeUIAPIError(w, http.StatusBadRequest, string(admin.CodeInvalid), err.Error())
		return
	}

	res, err := sys.RestoreDatabase(r.Context(), tmpPath)
	if err != nil {
		s.writeUIAdminError(w, r.URL.Path, err)
		return
	}
	resp := uiRestoreResponse{RestoreResult: res}
	if res.NeedsSetup && res.SetupToken != "" {
		resp.SetupPath = "/ui/setup/" + res.SetupToken
		s.log.Info("dashboard setup required", "url", s.origin.String()+resp.SetupPath)
	}
	clearSite(w)
	s.cookie(w, "", -1)
	writeUIJSON(w, http.StatusOK, resp)
}

type uiRestoreResponse struct {
	admin.RestoreResult
	SetupPath string `json:"setup_path,omitempty"`
}

var errRestoreTooLarge = errors.New("backup upload exceeds size limit")

func writeUploadedBackup(w http.ResponseWriter, r *http.Request) (string, error) {
	mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	var src io.Reader
	if strings.HasPrefix(mediaType, "multipart/") {
		r.Body = http.MaxBytesReader(w, r.Body, maxRestoreUploadBytes+(1<<20))
		mr, err := r.MultipartReader()
		if err != nil {
			return "", fmt.Errorf("invalid multipart upload: %w", err)
		}
		var picked io.ReadCloser
		for {
			part, err := mr.NextPart()
			if errors.Is(err, io.EOF) {
				break
			}
			if err != nil {
				return "", fmt.Errorf("read multipart upload: %w", err)
			}
			name := part.FormName()
			if name == "file" || name == "backup" || (picked == nil && part.FileName() != "") {
				picked = part
				break
			}
			_ = part.Close()
		}
		if picked == nil {
			return "", errors.New("multipart upload must include a backup file part")
		}
		defer picked.Close()
		src = picked
	} else {
		r.Body = http.MaxBytesReader(w, r.Body, maxRestoreUploadBytes)
		src = r.Body
	}

	f, err := os.CreateTemp("", "kman-restore-*.db")
	if err != nil {
		return "", err
	}
	tmpPath := f.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = f.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	n, err := io.Copy(f, io.LimitReader(src, maxRestoreUploadBytes+1))
	if err != nil {
		return tmpPath, err
	}
	if n > maxRestoreUploadBytes {
		return tmpPath, errRestoreTooLarge
	}
	if n == 0 {
		return tmpPath, errors.New("backup file is empty")
	}
	if err := f.Close(); err != nil {
		return tmpPath, err
	}
	cleanup = false
	return tmpPath, nil
}
