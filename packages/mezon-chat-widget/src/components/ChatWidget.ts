import type { LightClient } from 'mezon-light-sdk';
import { t } from '../i18n';
import headerIconSvg from '../icons/logo.svg';
import { ChatService } from '../services/ChatService';
import { ChatMessage, MezonLightChatConfig, UserInfo } from '../types';
import { LoginView } from './LoginView';
import { sanitizeSvgIcon } from './sanitizeSvgIcon';
export class ChatWidget {
   private container: HTMLElement;
   private messagesContainer: HTMLElement;
   private inputElement: HTMLInputElement;
   private inputArea: HTMLElement;
   private config: MezonLightChatConfig;
   private mezonClient: LightClient | null = null;
   private messages: ChatMessage[] = [];
   private loginView: LoginView | null = null;
   private isAuthenticated: boolean = false;
   private onLoginRequest: (() => void) | null = null;
   private onOpenChange: ((isOpen: boolean) => void) | null = null;
   private iconHeader: string = headerIconSvg;
   private chatService: ChatService | null = null;
   private destroyed: boolean = false;

   constructor(
      config: MezonLightChatConfig,
      onLoginRequest: () => void,
      savedSession?: any,
      onOpenChange?: (isOpen: boolean) => void,
      iconHeader?: string,
   ) {
      this.config = config;
      if (iconHeader) {
         this.iconHeader = iconHeader;
      }

      this.onLoginRequest = onLoginRequest;
      this.onOpenChange = onOpenChange ?? null;
      this.container = this.createContainer();
      this.messagesContainer = this.container.querySelector('.mlc-messages')!;
      this.inputElement = this.container.querySelector('.mlc-input')!;
      this.inputArea = this.container.querySelector('.mlc-input-area')!;
      this.setupEventListeners();

      if (savedSession) {
         this.restoreSession(savedSession);
      } else {
         this.showLoginView();
      }
   }

   private async restoreSession(session: any): Promise<void> {
      try {
         const { LightClient } = await import('mezon-light-sdk');
         if (this.destroyed) return;
         const defaultServerKey = 'HTTP3m3zonPr0dkey:';

         const client = LightClient.initClient({
            token: session.token,
            refresh_token: session.refresh_token,
            api_url: session.api_url,
            ws_url: session.ws_url,
            user_id: session.user_id,
            serverkey: defaultServerKey,
         });

         const isExpired = await client.isSessionExpired();
         if (this.destroyed) return;
         if (isExpired) {
            const refreshExpired = await client.isRefreshSessionExpired();
            if (this.destroyed) return;
            if (refreshExpired) {
               throw new Error('Refresh token also expired');
            }
            await client.refreshSession();
            if (this.destroyed) return;

            if (this.config.saveSession) {
               const { StorageService } = await import(
                  '../services/StorageService'
               );
               if (this.destroyed) return;
               const storage = new StorageService();
               storage.save({
                  ...client.session,
                  user_id: session.user_id,
                  username: session.username,
                  name: session.name,
               });
            }
         }

         if (this.destroyed) return;
         await this.handleLoginSuccess(client, {
            user_id: session.user_id,
            username: session.username,
            name: session.name,
         });
      } catch (error) {
         if (this.destroyed) return;
         console.error('Failed to restore session:', error);
         const { StorageService } = await import('../services/StorageService');
         if (this.destroyed) return;
         new StorageService().clear();
         this.showLoginView();
      }
   }

   private createContainer(): HTMLElement {
      const container = document.createElement('div');
      container.className = 'mlc-container';
      container.innerHTML = `
    <div class="mlc-header">
      <div class="mlc-header-title-wrap">
        <div class="mlc-header-icon"></div>
        <h3 class="mlc-header-title">${t('chatSupport')}</h3>
      </div>
      <button class="mlc-close-btn" aria-label="Close chat">×</button>
    </div>
    <div class="mlc-messages"></div>
    <div class="mlc-input-area" style="display: none;">
      <input type="text" class="mlc-input" placeholder="${t('typeMessage')}" />
      <button class="mlc-send-btn">${t('send')}</button>
    </div>
  `;

      const iconWrapper = container.querySelector(
         '.mlc-header-icon',
      ) as HTMLElement;
      const icon = this.iconHeader?.trim() || '';

      if (icon.startsWith('<svg') || icon.startsWith('<?xml')) {
         const svgElement = sanitizeSvgIcon(icon);

         if (svgElement) {
            if (!svgElement.getAttribute('viewBox')) {
               const w = svgElement.getAttribute('width') || '240';
               const h = svgElement.getAttribute('height') || '241';
               svgElement.setAttribute('viewBox', `0 0 ${w} ${h}`);
            }
            svgElement.removeAttribute('width');
            svgElement.removeAttribute('height');
            svgElement.style.display = 'block';
            svgElement.style.width = '100%';
            svgElement.style.height = '100%';

            iconWrapper.appendChild(svgElement);
         }
      } else if (icon) {
         const img = document.createElement('img');
         img.src = icon;
         img.alt = 'Support Image';
         img.className = 'mlc-header-icon-img';
         iconWrapper.appendChild(img);
      }

      return container;
   }

   private setupEventListeners(): void {
      const closeBtn = this.container.querySelector('.mlc-close-btn');
      const sendBtn = this.container.querySelector('.mlc-send-btn');

      closeBtn?.addEventListener('click', () => this.close());
      sendBtn?.addEventListener('click', () => this.sendMessage());

      this.inputElement.addEventListener('keydown', (e) => {
         if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            this.sendMessage();
         }
      });
   }

   private showLoginView(): void {
      this.loginView = new LoginView(() => {
         if (this.onLoginRequest) {
            this.onLoginRequest();
         }
      });
      this.messagesContainer.innerHTML = '';
      this.messagesContainer.appendChild(this.loginView.getContainer());
   }

   public async handleLoginSuccess(
      client: LightClient,
      user: UserInfo,
   ): Promise<void> {
      if (this.destroyed) return;

      this.mezonClient = client;
      this.isAuthenticated = true;

      if (this.config.saveSession) {
         const { StorageService } = await import('../services/StorageService');
         if (this.destroyed) return;
         const storage = new StorageService();
         storage.save({
            ...client.session,
            user_id: user.user_id,
            username: user.username,
            name: user.name,
         });
      }

      if (this.loginView) {
         this.loginView.destroy();
         this.loginView = null;
      }

      this.messagesContainer.innerHTML = '';
      const welcomeMsg =
         this.config.welcomeMessage ||
         t('defaultWelcomeMessage').replace(
            '{0}',
            user.username || user.name || '',
         );
      this.addMessage({
         id: Date.now().toString(),
         content: welcomeMsg,
         sender: 'ai',
         timestamp: Date.now(),
      });

      this.inputArea.style.display = 'flex';

      await this.initializeChatService(client);
      if (this.destroyed) return;

      if (this.config.peerId) {
         await this.autoStartDM(this.config.peerId);
      }
   }

   private async autoStartDM(peerId: string): Promise<void> {
      if (this.destroyed) return;
      try {
         const chatService = this.chatService;
         if (!chatService) {
            console.warn('Chat service not initialized yet');
            return;
         }

         await chatService.startDM(peerId);
         if (this.destroyed) return;

         this.addMessage({
            id: Date.now().toString(),
            content: t('connectedStartChatting'),
            sender: 'ai',
            timestamp: Date.now(),
         });

         if (this.config.autoOpen) {
            this.open();
         }
      } catch (error) {
         if (this.destroyed) return;
         console.error('Failed to auto-start DM:', error);
         this.addMessage({
            id: Date.now().toString(),
            content: t('failedConnect'),
            sender: 'ai',
            timestamp: Date.now(),
         });
      }
   }

   private async initializeChatService(client: LightClient): Promise<void> {
      if (this.destroyed) return;
      if (this.chatService) {
         this.chatService.disconnect();
         this.chatService = null;
      }
      const chatService = new ChatService(client);
      this.chatService = chatService;
      try {
         await chatService.connect();
         if (this.destroyed || this.chatService !== chatService) {
            chatService.disconnect();
            return;
         }

         chatService.onMessage((msg) => {
            if (this.destroyed) return;
            if (msg.sender_id !== client.userId) {
               this.addMessage({
                  id: msg.id,
                  content: msg.content,
                  sender: 'ai',
                  timestamp: msg.timestamp,
               });
            }
         });

         chatService.onError((error) => {
            if (this.destroyed) return;
            console.error('Chat service error:', error);
            if (this.config.onError) {
               this.config.onError(error);
            }
         });
      } catch (error) {
         if (this.chatService === chatService) {
            this.chatService = null;
         }
         if (this.destroyed) {
            chatService.disconnect();
            return;
         }
         if (this.config.onError) {
            this.config.onError(error as Error);
         }
      }
   }

   public open(): void {
      this.setOpen(true);
   }

   public close(): void {
      this.setOpen(false);
   }

   public toggle(): void {
      this.setOpen(!this.container.classList.contains('open'));
   }

   private setOpen(isOpen: boolean): void {
      this.container.classList.toggle('open', isOpen);
      this.onOpenChange?.(isOpen);
   }

   private async sendMessage(): Promise<void> {
      if (!this.isAuthenticated) {
         console.warn('User not authenticated');
         return;
      }

      const text = this.inputElement.value.trim();
      if (!text) return;

      this.addMessage({
         id: Date.now().toString(),
         content: text,
         sender: 'user',
         timestamp: Date.now(),
      });

      this.inputElement.value = '';

      if (this.config.onMessage) {
         this.config.onMessage({ content: text, sender: 'user' });
      }

      const chatService = this.chatService;
      if (chatService) {
         try {
            if (!chatService.getCurrentChannelId()) {
               this.addMessage({
                  id: (Date.now() + 1).toString(),
                  content: t('configurePeerId'),
                  sender: 'ai',
                  timestamp: Date.now(),
               });
               return;
            }

            await chatService.sendMessage(text);
         } catch (error) {
            console.error('Failed to send message:', error);
            this.addMessage({
               id: (Date.now() + 1).toString(),
               content: t('failedSendMessage'),
               sender: 'ai',
               timestamp: Date.now(),
            });
         }
      }
   }

   public addMessage(message: ChatMessage): void {
      this.messages.push(message);

      const messageEl = document.createElement('div');
      messageEl.className = `mlc-message ${message.sender}`;
      messageEl.innerHTML = `
      <div class="mlc-message-bubble">${this.escapeHtml(message.content)}</div>
    `;

      this.messagesContainer.appendChild(messageEl);
      this.messagesContainer.scrollTop = this.messagesContainer.scrollHeight;
   }

   public setMezonClient(client: LightClient): void {
      this.mezonClient = client;
   }

   private escapeHtml(text: string): string {
      const div = document.createElement('div');
      div.textContent = text;
      return div.innerHTML;
   }

   public getContainer(): HTMLElement {
      return this.container;
   }

   public destroy(): void {
      this.destroyed = true;
      this.chatService?.disconnect();
      this.chatService = null;
      this.mezonClient = null;
      this.isAuthenticated = false;
      this.loginView?.destroy();
      this.loginView = null;
      this.container.remove();
   }
}
