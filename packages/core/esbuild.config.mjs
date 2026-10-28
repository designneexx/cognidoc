import { execSync } from 'child_process';
import * as esbuild from 'esbuild';

await esbuild.build({
    entryPoints: ['src/index.ts'],
    bundle: true,
    platform: 'node',
    outdir: 'dist',
    tsconfig: 'tsconfig.json',
    minify: true,
    plugins: [
        {
            name: 'TypeScriptDeclarationsPlugin',
            setup(build) {
                console.log('Generating TypeScript declarations...');
                build.onEnd((result) => {
                    if (result.errors.length > 0) return;
                    execSync('tsc && tsc-alias');
                    console.log('TypeScript declarations generated successfully.');
                });
            }
        }
    ]
});
