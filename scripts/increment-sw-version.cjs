#!/usr/bin/env node

/**
 * Increment Service Worker Version Script
 * Automatically increments the SW_VERSION in public/sw.js
 */

const fs = require('fs');
const path = require('path');

const SW_FILE_PATH = path.join(__dirname, '..', 'public', 'sw.js');
const MAIN_FILE_PATH = path.join(__dirname, '..', 'src', 'main.tsx');
const INDEX_FILE_PATH = path.join(__dirname, '..', 'index.html');

function incrementVersion(version) {
  const parts = version.split('.');
  const major = parseInt(parts[0]) || 0;
  const minor = parseInt(parts[1]) || 0;
  const patch = parseInt(parts[2]) || 0;
  
  // Increment patch version
  return `${major}.${minor}.${patch + 1}`;
}

function updateServiceWorkerVersion() {
  try {
    // Read the service worker file
    const content = fs.readFileSync(SW_FILE_PATH, 'utf8');
    
    // Find current version
    const versionRegex = /const SW_VERSION = ['"]([^'"]+)['"]/;
    const match = content.match(versionRegex);
    
    if (!match) {
      console.error('❌ Could not find SW_VERSION in sw.js');
      process.exit(1);
    }
    
    const currentVersion = match[1];
    const newVersion = incrementVersion(currentVersion);
    
    // Add build timestamp comment
    const buildDate = new Date().toISOString();
    
    // Replace version in content (including any existing comment)
    let updatedContent = content.replace(
      /const SW_VERSION = ['"]([^'"]+)['"];.*$/m,
      `const SW_VERSION = '${newVersion}'; // Built: ${buildDate}`
    );
    
    // Write back to file
    fs.writeFileSync(SW_FILE_PATH, updatedContent, 'utf8');
    
    console.log(`✅ Service Worker version updated: ${currentVersion} → ${newVersion}`);
    console.log(`📅 Build timestamp: ${buildDate}`);
    
    // Update APP_VERSION in both main.tsx and index.html
    updateMainAppVersion(newVersion);
    updateIndexHtmlVersion(newVersion);
    
  } catch (error) {
    console.error('❌ Error updating service worker version:', error.message);
    process.exit(1);
  }
}

function updateMainAppVersion(version) {
  try {
    const content = fs.readFileSync(MAIN_FILE_PATH, 'utf8');
    
    // Find and update APP_VERSION (including commented versions)
    const updatedContent = content.replace(
      /\/\/ const APP_VERSION = ['"]([^'"]+)['"]/,
      `// const APP_VERSION = '${version}'`
    );
    
    fs.writeFileSync(MAIN_FILE_PATH, updatedContent, 'utf8');
    console.log(`✅ Main app version updated to: ${version}`);
  } catch (error) {
    console.warn('⚠️ Could not update main.tsx version:', error.message);
  }
}

function updateIndexHtmlVersion(version) {
  try {
    const content = fs.readFileSync(INDEX_FILE_PATH, 'utf8');
    
    // The version lives in <meta name="app-version" content="…"> (read by
    // public/app-boot.js). It must not move back into an inline <script>: the
    // CSP no longer allows inline script.
    const META_RE = /(<meta\s+name="app-version"\s+content=")[^"]*(")/;
    if (!META_RE.test(content)) {
      console.error('❌ Could not find <meta name="app-version"> in index.html');
      process.exit(1);
    }
    const updatedContent = content.replace(META_RE, `$1${version}$2`);
    
    fs.writeFileSync(INDEX_FILE_PATH, updatedContent, 'utf8');
    console.log(`✅ Index.html version updated to: ${version}`);
  } catch (error) {
    console.warn('⚠️ Could not update index.html version:', error.message);
  }
}

// Run the update
updateServiceWorkerVersion();
