import {
	App,
	MarkdownView,
	Notice,
	Plugin,
	PluginSettingTab,
	Setting,
	TFile,
	requestUrl,
	moment,
	normalizePath
} from 'obsidian';

// --- 接口定义 ---

interface MemosSettings {
	memosHost: string;
	memosToken: string;
	insertMode: 'block' | 'cursor';
	dailyNotePath: string;    // 新增：DailyNote 存放路径
	dailyNoteFormat: string;  // 新增：DailyNote 日期格式
	headerTemplate: string;
	memoFormat: string;
}

const DEFAULT_SETTINGS: MemosSettings = {
	memosHost: 'https://demo.usememos.com',
	memosToken: '',
	insertMode: 'block',
	dailyNotePath: '/',             // 默认为根目录，若在根目录请填 "/" 或留空
	dailyNoteFormat: 'YYYY-MM-DD',  // 默认格式
	headerTemplate: '## 📝 Memos',
	memoFormat: '- **{{time}}** {{content}}'
}

interface MemoDTO {
	id: number;
	name?: string; // v1 API resource name
	uid?: string;
	// 兼容不同版本的状态字段
	rowStatus?: string; 
	state?: string;
	creator: string;
	createdTs?: number;    // 旧版 API 字段 (Unix Timestamp)
	createTime?: string;   // 新版 API 字段 (ISO String)
	updateTime?: string;
	content: string;
	resourceList?: any[];
}

// --- 主插件类 ---

export default class MemosSyncPlugin extends Plugin {
	settings: MemosSettings;

	async onload() {
		await this.loadSettings();

		// 1. 添加 Ribbon 图标
		this.addRibbonIcon('refresh-cw', 'Sync Memos', (evt: MouseEvent) => {
			this.syncMemos();
		});

		// 2. 添加命令
		this.addCommand({
			id: 'sync-memos-today',
			name: 'Sync today\'s memos',
			callback: () => {
				this.syncMemos();
			}
		});

		// 3. 添加设置页
		this.addSettingTab(new MemosSettingTab(this.app, this));
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}

	// --- 核心同步逻辑 ---

	async syncMemos() {
		const { memosHost, memosToken, dailyNotePath, dailyNoteFormat } = this.settings;

		if (!memosHost || !memosToken) {
			new Notice('❌ 请先配置 Memos 服务器地址和 Token');
			return;
		}

		try {
			new Notice('⏳ 开始同步 Memos...');

			const now = moment(); 
			
			// 1. 确定目标文件路径 (不再依赖 daily-notes-interface，使用自定义配置)
			const dateStr = now.format(dailyNoteFormat);
			const fileName = `${dateStr}.md`;
			
			// 规范化路径，处理可能存在的路径拼接问题 (如 path 为空或含多余斜杠)
			// 如果 dailyNotePath 为空，normalizePath 会处理为根目录
			const folderPath = dailyNotePath ? dailyNotePath : '/';
			const fullPath = normalizePath(`${folderPath}/${fileName}`);

			const file = this.app.vault.getAbstractFileByPath(fullPath);

			// 2. 检查文件是否存在
			if (!file || !(file instanceof TFile)) {
				new Notice(`❌ 目标 Daily Note 不存在: ${fullPath}`);
				return;
			}

			// 3. 计算 API 请求的时间范围
			const startTime = now.startOf('day').unix();
			const endTime = now.endOf('day').unix();

			// 4. 请求 Memos API
			const memos = await this.fetchMemos(memosHost, memosToken, startTime, endTime);

			// 5. 客户端过滤 (仅保留正常状态的 Memo)
			const validMemos = memos.filter(m => {
				const status = m.rowStatus || m.state || "NORMAL";
				return status === "NORMAL";
			});

			if (validMemos.length === 0) {
				new Notice('📭 今日暂无 Memos (或记录已归档)');
				return;
			}

			// 6. 转换数据
			const formattedContent = this.formatMemos(validMemos);

			// 7. 写入文件
			await this.writeToNote(file, formattedContent);
			
			new Notice(`✅ 同步完成！共 ${validMemos.length} 条记录`);

		} catch (error) {
			console.error("Sync Error:", error);
			new Notice(`❌ 同步失败: ${error.message}`);
		}
	}

	async fetchMemos(host: string, token: string, start: number, end: number): Promise<MemoDTO[]> {
		// Filter 策略: 仅按时间过滤，防止 API 版本差异导致的 400 错误
		const filter = `created_ts >= ${start} && created_ts < ${end}`;
		
		const baseUrl = host.replace(/\/$/, '');
		const url = `${baseUrl}/api/v1/memos?filter=${encodeURIComponent(filter)}&pageSize=200`;

		try {
			const response = await requestUrl({
				url: url,
				method: 'GET',
				headers: {
					'Authorization': `Bearer ${token}`
				},
				throw: false
			});

			if (response.status !== 200) {
				console.error("Memos API Error Response:", response.text);
				throw new Error(`Memos API 报错 (${response.status})，请查看控制台详情。`);
			}

			const data = response.json;
			let memoList: MemoDTO[] = [];
			
			if (Array.isArray(data)) {
				memoList = data;
			} else if (data.memos && Array.isArray(data.memos)) {
				memoList = data.memos;
			}

			return memoList;
		} catch (error) {
			console.error("Fetch Memos Failed:", error);
			throw error;
		}
	}

	formatMemos(memos: MemoDTO[]): string {
		const lines: string[] = [];

		// 排序函数：优先使用 createdTs，没有则解析 createTime
		memos.sort((a, b) => {
			const timeA = a.createdTs ?? moment(a.createTime).unix();
			const timeB = b.createdTs ?? moment(b.createTime).unix();
			return timeA - timeB;
		});

		for (const memo of memos) {
			// --- 修复日期解析问题 ---
			let mDate;
			if (memo.createTime) {
				// 新版 API 返回 ISO String (e.g. 2024-01-01T12:00:00Z)
				mDate = moment(memo.createTime);
			} else if (memo.createdTs) {
				// 旧版 API 返回 Unix 秒
				mDate = moment.unix(memo.createdTs);
			} else {
				mDate = moment(); // Fallback
			}

			// 准备模板变量
			const timeStr = mDate.format('HH:mm');
			const dateStr = mDate.format('YYYY-MM-DD');
			const dateTimeStr = mDate.format('YYYY-MM-DD HH:mm:ss');
			const idStr = String(memo.id || memo.name || '');
			
			let content = memo.content;

			// 图片鉴权修复
			const imgRegex = /!\[(.*?)\]\((.*?)\)/g;
			content = content.replace(imgRegex, (match, alt, url) => {
				if (!url.startsWith('http') || url.includes(this.settings.memosHost)) {
					const separator = url.includes('?') ? '&' : '?';
					return `![${alt}](${url}${separator}token=${this.settings.memosToken})`;
				}
				return match;
			});

			// 替换模板变量
			let line = this.settings.memoFormat
				.replace('{{id}}', idStr)
				.replace('{{time}}', timeStr)
				.replace('{{date}}', dateStr)
				.replace('{{datetime}}', dateTimeStr)
				.replace('{{content}}', content)
				.replace('{{tags}}', '') 
				.replace('{{creator}}', memo.creator || '')
				.replace('{{status}}', memo.rowStatus || memo.state || 'NORMAL');
			
			lines.push(line);
		}

		return lines.join('\n');
	}

	async writeToNote(file: TFile, content: string) {
		if (this.settings.insertMode === 'cursor') {
			const activeView = this.app.workspace.getActiveViewOfType(MarkdownView);
			if (activeView && activeView.file && activeView.file.path === file.path) {
				const editor = activeView.editor;
				editor.replaceSelection(content + '\n');
			} else {
				new Notice('⚠️ 请打开目标 Daily Note 以使用光标插入模式');
			}
		} else {
			// Block Mode
			const fileContent = await this.app.vault.read(file);
			
			const startTag = '<!-- Memos Start -->';
			const endTag = '<!-- Memos End -->';
			const header = this.settings.headerTemplate;

			const newBlock = `${startTag}\n${header}\n${content}\n${endTag}`;
			const regex = new RegExp(`${startTag}[\\s\\S]*?${endTag}`, 'm');

			let newFileContent = '';
			if (regex.test(fileContent)) {
				newFileContent = fileContent.replace(regex, newBlock);
			} else {
				const prefix = fileContent.endsWith('\n') ? '\n' : '\n\n';
				newFileContent = fileContent + prefix + newBlock;
			}

			if (fileContent !== newFileContent) {
				await this.app.vault.modify(file, newFileContent);
			}
		}
	}
}

// --- 设置页面 ---

class MemosSettingTab extends PluginSettingTab {
	plugin: MemosSyncPlugin;

	constructor(app: App, plugin: MemosSyncPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl('h2', { text: 'Memos Sync Settings' });

		// 1. 服务器配置
		new Setting(containerEl)
			.setName('Memos Host URL')
			.setDesc('例如: https://memos.example.com (不需要 /api/v1)')
			.addText(text => text
				.setPlaceholder('https://...')
				.setValue(this.plugin.settings.memosHost)
				.onChange(async (value) => {
					this.plugin.settings.memosHost = value;
					await this.plugin.saveSettings();
				}));

		new Setting(containerEl)
			.setName('Access Token')
			.setDesc('在 Memos 设置 -> 个人 -> Access Token 中获取')
			.addText(text => text
				.setPlaceholder('eyJhbGciOi...')
				.setValue(this.plugin.settings.memosToken)
				.onChange(async (value) => {
					this.plugin.settings.memosToken = value;
					await this.plugin.saveSettings();
				}));

		// 2. 同步行为配置
		containerEl.createEl('h3', { text: '同步行为 (Sync Behavior)' });

		new Setting(containerEl)
			.setName('插入模式')
			.setDesc('Block 模式支持多次同步去重；Cursor 模式仅粘贴。')
			.addDropdown(drop => drop
				.addOption('block', 'Block Mode (推荐)')
				.addOption('cursor', 'Cursor Mode')
				.setValue(this.plugin.settings.insertMode)
				.onChange(async (value: 'block' | 'cursor') => {
					this.plugin.settings.insertMode = value;
					await this.plugin.saveSettings();
				}));

		// 新增：Daily Note 路径配置
		new Setting(containerEl)
			.setName('Daily Note 存放路径')
			.setDesc('例如: "Daily" 或 "Journal/2024"。若在根目录请留空或填 "/"。')
			.addText(text => text
				.setPlaceholder('Example: Daily')
				.setValue(this.plugin.settings.dailyNotePath)
				.onChange(async (value) => {
					this.plugin.settings.dailyNotePath = value;
					await this.plugin.saveSettings();
				}));

		// 新增：Daily Note 格式配置
		new Setting(containerEl)
			.setName('Daily Note 日期格式')
			.setDesc('Moment.js 格式，例如: "YYYY-MM-DD" 或 "YYYY/MM/YYYY-MM-DD"')
			.addText(text => text
				.setPlaceholder('YYYY-MM-DD')
				.setValue(this.plugin.settings.dailyNoteFormat)
				.onChange(async (value) => {
					this.plugin.settings.dailyNoteFormat = value;
					await this.plugin.saveSettings();
				}));

		// 3. 模板配置
		containerEl.createEl('h3', { text: '模板 (Templates)' });

		new Setting(containerEl)
			.setName('Header 模板')
			.setDesc('仅在 Block 模式下生效。')
			.addText(text => text
				.setValue(this.plugin.settings.headerTemplate)
				.onChange(async (value) => {
					this.plugin.settings.headerTemplate = value;
					await this.plugin.saveSettings();
				}));
		
		const descEl = document.createDocumentFragment();
		descEl.append(
			"支持变量:",
			descEl.createEl("br"),
			"- {{time}}: HH:mm",
			descEl.createEl("br"),
			"- {{date}}: YYYY-MM-DD",
			descEl.createEl("br"),
			"- {{datetime}}: YYYY-MM-DD HH:mm:ss",
			descEl.createEl("br"),
			"- {{content}}: 笔记内容",
			descEl.createEl("br"),
			"- {{id}}: Memo ID",
			descEl.createEl("br"),
			"- {{creator}}: 创建者名称"
		);

		new Setting(containerEl)
			.setName('内容模板')
			.setDesc(descEl)
			.addTextArea(text => text
				.setValue(this.plugin.settings.memoFormat)
				.setPlaceholder('- {{time}} {{content}}')
				.onChange(async (value) => {
					this.plugin.settings.memoFormat = value;
					await this.plugin.saveSettings();
				}));
	}
}