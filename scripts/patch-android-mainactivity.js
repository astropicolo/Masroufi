#!/usr/bin/env node
/**
 * Capacitor post-sync hook (`capacitor:sync:after`):
 * Enables WebView media playback without user gesture in MainActivity.java
 * so the Masroufi launch intro sound plays smoothly on Android,
 * without breaking BridgeActivity or existing mic/push permissions.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const repoRoot = path.resolve(__dirname, '..');
const mainActivityPath = path.join(
  repoRoot,
  'android',
  'app',
  'src',
  'main',
  'java',
  'dz',
  'masroufi',
  'app',
  'MainActivity.java'
);

if (!fs.existsSync(mainActivityPath)) {
  // No Android platform generated yet (e.g. web-only sync)
  process.exit(0);
}

const current = fs.readFileSync(mainActivityPath, 'utf8');
if (current.includes('setMediaPlaybackRequiresUserGesture(false)')) {
  console.log('[masroufi] MainActivity.java already enables WebView audio autoplay.');
  process.exit(0);
}

const targetContent = `package dz.masroufi.app;

import android.os.Bundle;
import android.webkit.WebSettings;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        enableWebViewAudioAutoplay();
    }

    @Override
    public void onStart() {
        super.onStart();
        enableWebViewAudioAutoplay();
    }

    private void enableWebViewAudioAutoplay() {
        if (this.bridge != null) {
            WebView webView = this.bridge.getWebView();
            if (webView != null) {
                WebSettings settings = webView.getSettings();
                if (settings != null) {
                    settings.setMediaPlaybackRequiresUserGesture(false);
                }
            }
        }
    }
}
`;

// Only overwrite cleanly if MainActivity is still the stock Capacitor empty subclass;
// otherwise surgically inject into existing class body so custom overrides are preserved.
const isStockCapacitorActivity =
  /public\s+class\s+MainActivity\s+extends\s+BridgeActivity\s*\{\s*\}/.test(current);

let updated;
if (isStockCapacitorActivity) {
  updated = targetContent;
} else {
  updated = current;
  const importsToAdd = [
    'import android.os.Bundle;',
    'import android.webkit.WebSettings;',
    'import android.webkit.WebView;'
  ].filter((imp) => !updated.includes(imp));

  if (importsToAdd.length > 0) {
    updated = updated.replace(
      /(package\s+[^;]+;\s*)/,
      `$1\n${importsToAdd.join('\n')}\n`
    );
  }

  const helperMethod = `
    private void enableWebViewAudioAutoplay() {
        if (this.bridge != null) {
            WebView webView = this.bridge.getWebView();
            if (webView != null) {
                WebSettings settings = webView.getSettings();
                if (settings != null) {
                    settings.setMediaPlaybackRequiresUserGesture(false);
                }
            }
        }
    }
`;

  if (/void\s+onCreate\s*\(\s*Bundle\s+\w+\s*\)/.test(updated)) {
    updated = updated.replace(
      /(super\.onCreate\s*\([^)]*\)\s*;)/,
      '$1\n        enableWebViewAudioAutoplay();'
    );
    updated = updated.replace(/\}\s*$/, `${helperMethod}}\n`);
  } else {
    updated = updated.replace(
      /\}\s*$/,
      `
    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        enableWebViewAudioAutoplay();
    }
${helperMethod}}
`
    );
  }
}

fs.writeFileSync(mainActivityPath, updated, 'utf8');
console.log('[masroufi] Patched MainActivity.java to enable WebView audio autoplay.');
