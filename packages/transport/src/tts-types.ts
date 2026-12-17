export interface ITTSClient {
    textToSpeechUrl(text: string): Promise<string>;
}
