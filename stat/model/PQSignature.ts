import {DataTypes, Model, Sequelize} from "sequelize";
import {createTable} from "../service/DBProvider";

export interface IPQSignature {
    hash: string;
    epoch: number;
    scheme: number;
    publicKey: string;
    signature: string;
}

const PQ_SIGNATURE_SQL = `CREATE TABLE IF NOT EXISTS \`pq_signature\` (
    \`hash\` char(66) NOT NULL,
    \`epoch\` bigint unsigned NOT NULL,
    \`scheme\` int unsigned NOT NULL,
    \`publicKey\` mediumtext NOT NULL,
    \`signature\` mediumtext NOT NULL,
    PRIMARY KEY (\`hash\`),
    KEY \`idx_pq_signature_epoch\` (\`epoch\` DESC)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`;

export class PQSignature extends Model<IPQSignature> implements IPQSignature {
    hash: string;
    epoch: number;
    scheme: number;
    publicKey: string;
    signature: string;

    static register(sequelize: Sequelize) {
        PQSignature.init({
            hash: {type: DataTypes.CHAR(66), allowNull: false, primaryKey: true},
            epoch: {type: DataTypes.BIGINT({unsigned: true}), allowNull: false},
            scheme: {type: DataTypes.INTEGER({unsigned: true}), allowNull: false},
            publicKey: {type: DataTypes.TEXT('medium'), allowNull: false},
            signature: {type: DataTypes.TEXT('medium'), allowNull: false},
        }, {
            sequelize,
            tableName: 'pq_signature',
            timestamps: false,
            indexes: [{name: 'idx_pq_signature_epoch', fields: [{name: 'epoch', order: 'DESC'}]}],
        });
    }
}

export async function createPQSignatureTable(sequelize: Sequelize) {
    return createTable(sequelize, PQ_SIGNATURE_SQL)
        .then(() => PQSignature.register(sequelize));
}
