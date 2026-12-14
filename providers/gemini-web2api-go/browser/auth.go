package main

import (
	"crypto/sha256"
	"crypto/subtle"
	"net/http"
	"strings"
)

func (g *gateway) authenticated(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !g.authorized(r) {
			w.Header().Set("WWW-Authenticate", "Bearer")
			writeAPIError(w, &apiError{http.StatusUnauthorized, "authentication_error", "invalid_api_key", "A valid Bearer API key is required."})
			return
		}
		next(w, r)
	}
}

func (g *gateway) authorized(r *http.Request) bool {
	hasBearer, bearerOK := g.extractBearerKey(r)
	return hasBearer && bearerOK
}

func (g *gateway) authenticatedAnthropic(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if !g.authorizedByHeaders(r, "x-api-key") {
			w.Header().Set("WWW-Authenticate", "Bearer")
			anthropicResponder{}.writeError(w, &apiError{
				http.StatusUnauthorized, "authentication_error", "invalid_api_key",
				"A valid API key is required via x-api-key or Authorization: Bearer.",
			})
			return
		}
		next(w, r)
	}
}

func (g *gateway) authenticatedGemini(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Has("key") || !g.authorizedByHeaders(r, "x-goog-api-key") {
			w.Header().Set("WWW-Authenticate", "Bearer")
			geminiResponder{}.writeError(w, &apiError{
				http.StatusUnauthorized, "authentication_error", "invalid_api_key",
				"A valid API key is required via x-goog-api-key or Authorization: Bearer; query-string keys are rejected.",
			})
			return
		}
		next(w, r)
	}
}

func (g *gateway) authorizedByHeaders(r *http.Request, altHeader string) bool {
	hasBearer, bearerOK := g.extractBearerKey(r)
	hasAlt, altOK := g.extractSingleHeaderKey(r, altHeader)
	if !hasBearer && !hasAlt {
		return false
	}
	if hasBearer && !bearerOK {
		return false
	}
	if hasAlt && !altOK {
		return false
	}
	return true
}

func (g *gateway) extractBearerKey(r *http.Request) (present bool, valid bool) {
	headers := r.Header.Values("Authorization")
	if len(headers) == 0 {
		return false, false
	}
	if len(headers) != 1 {
		return true, false
	}
	scheme, token, found := strings.Cut(headers[0], " ")
	if !found || !strings.EqualFold(scheme, "Bearer") {
		return true, false
	}
	return true, g.matchesKey(token)
}

func (g *gateway) extractSingleHeaderKey(r *http.Request, name string) (present bool, valid bool) {
	headers := r.Header.Values(name)
	if len(headers) == 0 {
		return false, false
	}
	if len(headers) != 1 {
		return true, false
	}
	return true, g.matchesKey(headers[0])
}

func (g *gateway) matchesKey(token string) bool {
	if token == "" {
		return false
	}
	digest := sha256.Sum256([]byte(token))
	return subtle.ConstantTimeCompare(digest[:], g.keyDigest[:]) == 1
}
