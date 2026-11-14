import { env, pipeline, RawImage } from '@xenova/transformers';
import Jimp from 'jimp';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegStatic from 'ffmpeg-static';
import wavefilepkg from 'wavefile';
const WaveFile = wavefilepkg.WaveFile || wavefilepkg;
import fs from 'fs';
import path from 'path';
import os from 'os';

ffmpeg.setFfmpegPath(ffmpegStatic);

// Disable remote models if you want to strictly use local models, 
// but by default, it will download ONNX models to local cache on first run.
env.allowLocalModels = true;
env.useBrowserCache = false; // Important for Node.js environment

let featureExtractor = null;
let transcriber = null;

export async function initializeAI() {
  if (featureExtractor) return;
  try {
    console.log("Loading AI Vision Model (CLIP)... This may take a minute on first run.");
    featureExtractor = await pipeline('image-feature-extraction', 'Xenova/clip-vit-base-patch32');
    console.log("AI Vision Model loaded successfully!");
  } catch (err) {
    console.error("Failed to load AI Vision Model:", err);
  }
}

export async function initializeVoiceAI() {
  if (transcriber) return;
  try {
    console.log("Loading AI Voice Model (Whisper Tiny)... This may take a minute on first run.");
    transcriber = await pipeline('automatic-speech-recognition', 'Xenova/whisper-tiny.en', { quantized: true });
    console.log("AI Voice Model loaded successfully!");
  } catch (err) {
    console.error("Failed to load AI Voice Model:", err);
  }
}

/**
 * Given an image buffer, resize/process it, and generate a 512-dimensional vector.
 * @param {Buffer} imageBuffer - Raw image buffer (from upload or DB)
 * @returns {Array<number>} - 512d array
 */
export async function generateImageEmbedding(imageBuffer) {
  if (!featureExtractor) {
    await initializeAI();
  }

  if (!featureExtractor) {
    throw new Error('AI Vision Model (CLIP) failed to load. Cannot generate image embedding.');
  }

  try {
    // Resize image to 224x224 using Jimp (pure JS, no native binaries)
    const image = await Jimp.read(imageBuffer);
    // Use resize() — cover() was removed/renamed in jimp 0.22.x
    image.resize(224, 224);
    
    // Extract raw RGBA pixel data
    const { data, width, height } = image.bitmap;
    
    // Create a RawImage instance directly from the pixel data (4 channels for RGBA)
    const rawImage = new RawImage(new Uint8ClampedArray(data), width, height, 4);

    // Generate embedding directly from RawImage
    const output = await featureExtractor(rawImage);
    return Array.from(output.data);
  } catch (err) {
    console.error('[AI] generateImageEmbedding failed:', err.message);
    throw err;
  }
}

/**
 * Transcribes audio buffer to text using Whisper
 */
export async function transcribeAudio(audioBuffer, originalFilename) {
  if (!transcriber) {
    await initializeVoiceAI();
  }

  return new Promise((resolve, reject) => {
    // 1. Write the incoming buffer (e.g. .m4a or .caf) to a temporary file
    const tempInput = path.join(os.tmpdir(), `input-${Date.now()}-${originalFilename}`);
    const tempWav = path.join(os.tmpdir(), `output-${Date.now()}.wav`);
    
    fs.writeFileSync(tempInput, audioBuffer);

    // 2. Use ffmpeg to convert to 16kHz, mono, 16-bit PCM WAV
    ffmpeg(tempInput)
      .toFormat('wav')
      .audioChannels(1)
      .audioFrequency(16000)
      .on('error', (err) => {
        fs.unlinkSync(tempInput);
        reject(new Error("FFmpeg Conversion Error: " + err.message));
      })
      .on('end', async () => {
        try {
          // 3. Read the converted WAV file using wavefile
          const wavBuffer = fs.readFileSync(tempWav);
          const wav = new WaveFile(wavBuffer);
          wav.toBitDepth('32f');
          wav.toSampleRate(16000);
          
          let audioData = wav.getSamples();
          if (Array.isArray(audioData)) {
            if (audioData.length > 0) audioData = audioData[0];
            else audioData = new Float32Array(0);
          }

          // 4. Run Whisper with explicit english locking and a strong jewelry prompt
          const result = await transcriber(audioData, { 
             language: 'english', 
             task: 'transcribe',
             prompt: 'gold ring diamond necklace silver jewelry bracelets earrings pendant mangalsutra chain bangles men women solitaire'
          });
          
          // Cleanup
          fs.unlinkSync(tempInput);
          fs.unlinkSync(tempWav);
          
          resolve(result.text.trim());
        } catch (e) {
          if (fs.existsSync(tempInput)) fs.unlinkSync(tempInput);
          if (fs.existsSync(tempWav)) fs.unlinkSync(tempWav);
          reject(e);
        }
      })
      .save(tempWav);
  });
}
