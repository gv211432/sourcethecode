import { chromium, Browser, Page } from 'playwright';
import * as fs from 'fs';
import * as path from 'path';
import { URL } from 'url';

interface SourceFile {
  url: string;
  content: string;
  fileName: string;
  fileType: string;
}

interface ParsedSource {
  originalUrl: string;
  localPath: string;
  content: string;
  fileType: string;
}

class SourceDownloaderAndParser {
  private browser: Browser | null = null;
  private page: Page | null = null;
  private baseUrl: string;
  private outputDir: string;

  constructor(baseUrl: string, outputDir: string = './downloaded_source') {
    this.baseUrl = baseUrl;
    this.outputDir = outputDir;
  }

  async initialize(): Promise<void> {
    console.log('Initializing browser...');
    this.browser = await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-web-security',
        '--disable-features=VizDisplayCompositor',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--disable-default-apps',
        '--disable-extensions',
        '--disable-plugins',
        '--disable-sync',
        '--disable-translate',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        '--disable-ipc-flooding-protection'
      ]
    });

    this.page = await this.browser.newPage({
      viewport: { width: 1920, height: 1080 },
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      extraHTTPHeaders: {
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5',
        'Accept-Encoding': 'gzip, deflate, br',
        'DNT': '1',
        'Connection': 'keep-alive',
        'Upgrade-Insecure-Requests': '1',
      }
    });

    // Set timeout for page operations
    this.page.setDefaultTimeout(30000);
    this.page.setDefaultNavigationTimeout(60000);

    // Enable request interception to capture all network requests
    await this.page.route('**/*', (route) => {
      route.continue();
    });

    // Create output directory
    if (!fs.existsSync(this.outputDir)) {
      fs.mkdirSync(this.outputDir, { recursive: true });
    }
  }

  async navigateToSite(): Promise<void> {
    if (!this.page) throw new Error('Page not initialized');

    console.log(`Navigating to ${this.baseUrl}...`);

    try {
      // Try with shorter timeout first, then fallback to longer timeout
      await this.page.goto(this.baseUrl, {
        waitUntil: 'domcontentloaded',
        timeout: 30000
      });

      // Wait for network to be mostly idle
      await this.page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {
        console.log('Network idle timeout, continuing...');
      });

    } catch (error) {
      console.log('First attempt failed, trying with longer timeout and relaxed conditions...');

      try {
        // Fallback attempt with longer timeout and less strict conditions
        await this.page.goto(this.baseUrl, {
          waitUntil: 'load',
          timeout: 120000
        });
      } catch (secondError) {
        console.error('Failed to load page after multiple attempts:', secondError);

        // Try to diagnose the issue
        try {
          const response = await this.page.evaluate(() => {
            return {
              url: window.location.href,
              title: document.title,
              readyState: document.readyState,
              bodyExists: !!document.body,
              hasContent: document.body ? document.body.innerHTML.length > 0 : false
            };
          });
          console.log('Page state:', response);
        } catch (diagnosticError) {
          console.log('Could not diagnose page state:', diagnosticError);
        }

        throw new Error(`Failed to navigate to ${this.baseUrl}: ${secondError instanceof Error ? secondError.message : 'Unknown error'}`);
      }
    }

    console.log('Page loaded successfully');
  }

  async captureSourceFiles(): Promise<SourceFile[]> {
    if (!this.page) throw new Error('Page not initialized');

    console.log('Capturing source files from browser...');

    // Get all source files from the browser's dev tools
    const sourceFiles = await this.page.evaluate(() => {
      const files: SourceFile[] = [];

      // Method 1: Try to get files from webpack sources
      if ((window as any).webpackJsonp) {
        const modules = (window as any).webpackJsonp;
        for (const chunk of modules) {
          if (chunk[1]) {
            for (const [moduleId, moduleFn] of Object.entries(chunk[1])) {
              try {
                const source = (moduleFn as Function).toString();
                files.push({
                  url: `webpack:///${moduleId}`,
                  content: source,
                  fileName: `module_${moduleId}.js`,
                  fileType: 'javascript'
                });
              } catch (e) {
                console.warn('Error processing webpack module:', e);
              }
            }
          }
        }
      }

      // Method 2: Get all script tags
      const scripts = document.querySelectorAll('script[src]');
      scripts.forEach((script, index) => {
        const src = script.getAttribute('src');
        if (src) {
          files.push({
            url: new URL(src, window.location.origin).href,
            content: '',
            fileName: `script_${index}.js`,
            fileType: 'javascript'
          });
        }
      });

      // Method 3: Get all link tags for CSS
      const stylesheets = document.querySelectorAll('link[rel="stylesheet"][href]');
      stylesheets.forEach((link, index) => {
        const href = link.getAttribute('href');
        if (href) {
          files.push({
            url: new URL(href, window.location.origin).href,
            content: '',
            fileName: `style_${index}.css`,
            fileType: 'css'
          });
        }
      });

      return files;
    });

    // Download actual content for each file
    const downloadedFiles: SourceFile[] = [];

    for (const file of sourceFiles) {
      try {
        if (file.url.startsWith('webpack:///')) {
          // Webpack source maps
          downloadedFiles.push(file);
        } else {
          // Regular network files
          const response = await this.page!.request.fetch(file.url);
          const content = await response.text();

          // Determine better filename from URL
          const url = new URL(file.url);
          const pathname = url.pathname;
          const actualFileName = path.basename(pathname) || file.fileName;

          downloadedFiles.push({
            ...file,
            content,
            fileName: actualFileName
          });
        }
      } catch (error) {
        console.warn(`Failed to download ${file.url}:`, error);
      }
    }

    return downloadedFiles;
  }

  async extractSourceMaps(): Promise<SourceFile[]> {
    if (!this.page) throw new Error('Page not initialized');

    console.log('Extracting source maps...');
    const sourceMapFiles: SourceFile[] = [];

    // Get all JavaScript files and look for source map comments
    const jsFiles = await this.captureSourceFiles();

    for (const file of jsFiles) {
      if (file.fileType === 'javascript' && file.content) {
        // Look for source map comment
        const sourceMapMatch = file.content.match(/\/\/# sourceMappingURL=(.+)/);
        if (sourceMapMatch) {
          const sourceMapUrl = new URL(sourceMapMatch[1], file.url).href;

          try {
            const response = await this.page!.request.fetch(sourceMapUrl);
            const sourceMapContent = await response.text();
            const sourceMap = JSON.parse(sourceMapContent);

            // Extract original source files from source map
            if (sourceMap.sources && sourceMap.sourcesContent) {
              for (let i = 0; i < sourceMap.sources.length; i++) {
                const sourcePath = sourceMap.sources[i];
                const sourceContent = sourceMap.sourcesContent[i];

                if (sourceContent) {
                  sourceMapFiles.push({
                    url: sourcePath,
                    content: sourceContent,
                    fileName: path.basename(sourcePath),
                    fileType: this.getFileTypeFromExtension(sourcePath)
                  });
                }
              }
            }
          } catch (error) {
            console.warn(`Failed to process source map for ${file.url}:`, error);
          }
        }
      }
    }

    return sourceMapFiles;
  }

  async extractInlineScripts(): Promise<SourceFile[]> {
    if (!this.page) throw new Error('Page not initialized');

    console.log('Extracting inline scripts...');

    const inlineScripts = await this.page.evaluate(() => {
      const scripts: SourceFile[] = [];
      const scriptTags = document.querySelectorAll('script:not([src])');

      scriptTags.forEach((script, index) => {
        if (script.textContent?.trim()) {
          scripts.push({
            url: `inline://script_${index}`,
            content: script.textContent,
            fileName: `inline_script_${index}.js`,
            fileType: 'javascript'
          });
        }
      });

      // Extract inline styles
      const styleTags = document.querySelectorAll('style');
      styleTags.forEach((style, index) => {
        if (style.textContent?.trim()) {
          scripts.push({
            url: `inline://style_${index}`,
            content: style.textContent,
            fileName: `inline_style_${index}.css`,
            fileType: 'css'
          });
        }
      });

      return scripts;
    });

    return inlineScripts;
  }

  private getFileTypeFromExtension(filePath: string): string {
    const ext = path.extname(filePath).toLowerCase();
    switch (ext) {
      case '.ts':
        return 'typescript';
      case '.tsx':
        return 'typescript-react';
      case '.js':
        return 'javascript';
      case '.jsx':
        return 'javascript-react';
      case '.css':
        return 'css';
      case '.scss':
      case '.sass':
        return 'scss';
      case '.html':
        return 'html';
      default:
        return 'unknown';
    }
  }

  private sanitizeFileName(fileName: string): string {
    return fileName.replace(/[^a-zA-Z0-9.-]/g, '_');
  }

  private createDirectoryStructure(filePath: string): string {
    const dir = path.dirname(filePath);
    const fullDir = path.join(this.outputDir, dir);

    if (!fs.existsSync(fullDir)) {
      fs.mkdirSync(fullDir, { recursive: true });
    }

    return fullDir;
  }

  async saveFiles(files: SourceFile[]): Promise<ParsedSource[]> {
    const parsedSources: ParsedSource[] = [];

    for (const file of files) {
      try {
        // Create proper directory structure
        let relativePath = file.url;

        // Handle webpack URLs
        if (file.url.startsWith('webpack:///')) {
          relativePath = file.url.replace('webpack:///', '');
        } else if (file.url.startsWith('inline://')) {
          relativePath = file.fileName;
        } else {
          // Handle relative paths and URLs
          try {
            // Try to parse as absolute URL
            const url = new URL(file.url);
            relativePath = url.pathname.substring(1); // Remove leading slash
          } catch (urlError) {
            // Handle relative paths from source maps
            if (file.url.startsWith('./') || file.url.startsWith('../')) {
              relativePath = file.url;
            } else if (file.url.startsWith('/')) {
              relativePath = file.url.substring(1);
            } else {
              // Fallback to filename
              relativePath = file.fileName;
            }
          }
        }

        // Sanitize the path - allow relative paths but clean them
        relativePath = relativePath.replace(/^\.+\//g, '').replace(/\/+/g, '/');

        const sanitizedFileName = this.sanitizeFileName(path.basename(relativePath));
        const dirPath = path.dirname(relativePath);

        // Create directory structure
        const fullDir = this.createDirectoryStructure(dirPath);
        const fullPath = path.join(fullDir, sanitizedFileName);

        // Write file
        fs.writeFileSync(fullPath, file.content, 'utf8');

        parsedSources.push({
          originalUrl: file.url,
          localPath: path.relative(this.outputDir, fullPath),
          content: file.content,
          fileType: file.fileType
        });

        console.log(`Saved: ${path.relative(this.outputDir, fullPath)}`);

      } catch (error) {
        console.error(`Failed to save file ${file.fileName}:`, error);
      }
    }

    return parsedSources;
  }

  async generateReport(sources: ParsedSource[]): Promise<void> {
    const report = {
      timestamp: new Date().toISOString(),
      baseUrl: this.baseUrl,
      totalFiles: sources.length,
      fileTypes: {} as Record<string, number>,
      files: sources.map(s => ({
        originalUrl: s.originalUrl,
        localPath: s.localPath,
        fileType: s.fileType,
        size: s.content.length
      }))
    };

    // Count file types
    sources.forEach(s => {
      report.fileTypes[s.fileType] = (report.fileTypes[s.fileType] || 0) + 1;
    });

    // Save report
    const reportPath = path.join(this.outputDir, 'download_report.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

    console.log(`\nDownload complete!`);
    console.log(`Total files: ${sources.length}`);
    console.log(`File types:`, report.fileTypes);
    console.log(`Report saved to: ${reportPath}`);
  }

  async downloadAndParse(): Promise<ParsedSource[]> {
    try {
      await this.initialize();
      await this.navigateToSite();

      console.log('\n=== Starting source extraction ===');

      // Get all types of source files
      const networkFiles = await this.captureSourceFiles();
      const sourceMapFiles = await this.extractSourceMaps();
      const inlineFiles = await this.extractInlineScripts();

      // Combine all files
      const allFiles = [...networkFiles, ...sourceMapFiles, ...inlineFiles];

      // Remove duplicates based on URL
      const uniqueFiles = allFiles.filter((file, index, self) =>
        index === self.findIndex(f => f.url === file.url)
      );

      console.log(`\nFound ${uniqueFiles.length} unique files`);

      // Save files to disk
      const parsedSources = await this.saveFiles(uniqueFiles);

      // Generate report
      await this.generateReport(parsedSources);

      return parsedSources;

    } catch (error) {
      console.error('Error during download:', error);
      throw error;
    } finally {
      await this.close();
    }
  }

  async close(): Promise<void> {
    if (this.browser) {
      await this.browser.close();
      this.browser = null;
      this.page = null;
    }
  }
}

// Export for use as module
export { SourceDownloaderAndParser, SourceFile, ParsedSource };
export default SourceDownloaderAndParser;
