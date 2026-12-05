import tseslint from "typescript-eslint";

// The compiler builds the program; these rules check how its types are used.
export default tseslint.config({
	files: ["src/**/*.ts", "test/**/*.ts"],
	languageOptions: {
		parser: tseslint.parser,
		parserOptions: {
			projectService: true,
			tsconfigRootDir: import.meta.dirname,
		},
	},
	plugins: { "@typescript-eslint": tseslint.plugin },
	rules: {
		"@typescript-eslint/await-thenable": "error",
		"@typescript-eslint/no-floating-promises": "error",
		"@typescript-eslint/no-misused-promises": "error",
		"@typescript-eslint/no-unnecessary-type-assertion": "error",
		"@typescript-eslint/switch-exhaustiveness-check": "error",
		"@typescript-eslint/only-throw-error": "error",
	},
});
