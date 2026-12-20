// Seeds for the RGB e2e tests only: made for these tests, hold nothing, signet.
// They are apart from the default e2e seed because the engine fixes a wallet's
// address-reuse setting at creation, in its cloud backup too, and the web
// engine cannot replace a cloud copy made with another setting.
export const RGB_E2E_SEED = 'project wagon daughter obvious nephew observe find enable bus volcano foil tiger';
export const RGB_E2E_CLOUD_SEED = 'kingdom public juice sound true guide leaf link bicycle garage column bulb';
