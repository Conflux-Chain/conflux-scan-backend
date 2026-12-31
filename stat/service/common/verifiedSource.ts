export function formatVerifiedSource(language: string, input: {sources: Record<string, {content: string}>}) {
    const paths = Object.keys(input.sources);
    if (paths.length === 1 && paths[0] === '') {
        return {sourceCode: input.sources[''].content, codeFormat: language};
    }
    return {sourceCode: JSON.stringify(input), codeFormat: language + '(Json)'};
}
