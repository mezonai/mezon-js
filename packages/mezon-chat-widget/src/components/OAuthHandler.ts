import { LightClient } from 'mezon-light-sdk';
import { MezonLightChatConfig, OAuthTokens, UserInfo } from '../types';
import { MezonChatElement } from '..';
const defaultServerKey = 'HTTP3m3zonPr0dkey:';

type LoginResult = { client: LightClient; user: UserInfo } | null;

export class OAuthHandler {
  private config: MezonLightChatConfig;
  private popup: Window | null = null;
  private popupWatcher: number | undefined;
  private blockedAuthUrl: string | null = null;
  private pendingLogin: {
    resolve: (result: LoginResult) => void;
    reject: (error: unknown) => void;
  } | null = null;
  private authEpoch: number = 0;

  constructor(config: MezonLightChatConfig) {
    this.config = config;
    this.setupMessageListener();
  }

  private setupMessageListener(): void {
    window.addEventListener('message', (event) => {
      if (event.origin !== window.location.origin || !this.popup || event.source !== this.popup) {
        return;
      }
      if (event.data && event.data.type === 'MEZON_LOGIN_SUCCESS') {
        this.releasePopup();
        this.handleLoginSuccess(event.data.data);
      }
    });
  }

  public async login(): Promise<LoginResult> {
    this.cancelPendingLogin();
    const epoch = this.authEpoch;
    return new Promise((resolve, reject) => {
      const oauthPath = this.config.apiOauthPath ?? 'api/auth/url';
      const full = this.config.apiBaseUrl.replace(/\/+$/, '') + '/' + oauthPath.replace(/^\/+/, ''); 
      const url = new URL(full).toString();

      this.pendingLogin = { resolve, reject };

      if (this.blockedAuthUrl) {
        const authUrl = this.blockedAuthUrl;
        this.blockedAuthUrl = null;
        this.openPopup(authUrl);
        return;
      }

      fetch(url)
        .then(res => res.json())
        .then(data => {
          if (epoch !== this.authEpoch) {
            return;
          }
          if (!data?.url) {
            throw new Error('The auth URL response has no url');
          }
          this.openPopup(data.url);
        })
        .catch(err => {
          if (epoch !== this.authEpoch) {
            return;
          }
          console.error('Failed to get auth URL:', err);
          if (this.config.onError) {
            this.config.onError(err);
          }
          this.pendingLogin = null;
          reject(err);
        });
    });
  }

  private openPopup(authUrl: string): void {
    const width = 500;
    const height = 600;
    const left = (window.screen.width / 2) - (width / 2);
    const top = (window.screen.height / 2) - (height / 2);

    this.popup = window.open(
      authUrl,
      '_blank',
      `width=${width},height=${height},top=${top},left=${left}`
    );
    if (!this.popup) {
      this.blockedAuthUrl = authUrl;
      this.pendingLogin?.reject(new Error('The login popup was blocked by the browser, click again to open it'));
      this.pendingLogin = null;
      return;
    }
    this.watchPopup(this.popup);
  }

  private watchPopup(popup: Window): void {
    let closedChecks = 0;
    this.popupWatcher = window.setInterval(() => {
      if (popup.closed && ++closedChecks > 1) {
        this.cancelPendingLogin();
      }
    }, 500);
  }

  private releasePopup(): void {
    window.clearInterval(this.popupWatcher);
    this.popup = null;
  }

  private async handleLoginSuccess(rawData: any): Promise<void> {
    const epoch = this.authEpoch;
    try {
      const data = MezonChatElement.oauthCallBack
        ? MezonChatElement.oauthCallBack(rawData)
        : rawData;

      if (!data?.tokens || !data?.user) {
        throw new Error('Invalid OAuth response data');
      }

      const { tokens, user } = data;

      const client = await LightClient.authenticate({
        id_token: tokens.id_token || tokens.access_token,
        user_id: user.user_id,
        username: user.username || user.name || '',
        serverkey: defaultServerKey
      });

      if (epoch !== this.authEpoch) {
        return;
      }

      if (this.config.onLogin) {
        this.config.onLogin(user);
      }

      this.pendingLogin?.resolve({ client, user });
      this.pendingLogin = null;
    } catch (error) {
      if (epoch !== this.authEpoch) {
        return;
      }
      console.error('Failed to initialize Mezon client:', error);
      if (this.config.onError) {
        this.config.onError(error as Error);
      }

      this.pendingLogin?.reject(error);
      this.pendingLogin = null;
    }
  }

  public cancelPendingLogin(): void {
    this.authEpoch++;
    this.popup?.close();
    this.releasePopup();
    this.pendingLogin?.resolve(null);
    this.pendingLogin = null;
  }

  public logout(): void {
    this.cancelPendingLogin();
    if (this.config.onLogout) {
      this.config.onLogout();
    }
  }
}
